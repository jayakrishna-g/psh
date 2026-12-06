/** Ephemeral POSIX command bridge. Lives only as long as the owning SSH session. */
export const remoteSessionAgent = String.raw`
import hmac, json, os, secrets, select, signal, socket, socketserver, struct, subprocess, sys, threading

TOKEN = secrets.token_urlsafe(32)
os.environ['CAIRNLY_SSH_SESSION_PYTHON'] = sys.executable
MAX_FRAME = 65536
active = set()
commands = set()
active_lock = threading.Lock()
closing = threading.Event()
slots = threading.BoundedSemaphore(16)
# Covers a finished command's teardown (process-group kill, pipe drain, close)
# so a caller whose client slot already freed is not rejected meanwhile.
SLOT_WAIT_SECONDS = 10

def client_gone(sock):
    # Readable with no bytes means the client closed while we waited.
    readable, _, _ = select.select([sock], [], [], 0)
    if not readable:
        return False
    try:
        return sock.recv(1, socket.MSG_PEEK) == b''
    except OSError:
        return True

def terminate(proc):
    if proc is not None:
        try:
            # The shell may have exited while its children still hold the pipes.
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # Another pump may have already reaped this process group.
            if proc.poll() is None:
                proc.kill()

def exact(sock, size):
    parts = bytearray()
    while len(parts) < size:
        data = sock.recv(size - len(parts))
        if not data:
            raise EOFError()
        parts.extend(data)
    return bytes(parts)

def receive(sock):
    kind, length = struct.unpack('!BI', exact(sock, 5))
    if length > MAX_FRAME:
        raise ValueError('Frame exceeds limit')
    return kind, exact(sock, length)

class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        sock = self.request
        proc = None
        lock = threading.Lock()
        acquired = False
        def send(kind, data):
            with lock:
                sock.sendall(struct.pack('!BI', kind, len(data)) + data)
        def error(message):
            send(6, json.dumps({'error': message}).encode())
        try:
            sock.settimeout(30)
            with active_lock:
                if closing.is_set():
                    return
                active.add(sock)
            kind, payload = receive(sock)
            request = json.loads(payload)
            if kind != 5 or not isinstance(request, dict) or not hmac.compare_digest(str(request.get('token', '')), TOKEN):
                error('Session authentication failed')
                return
            command = request.get('command')
            timeout = request.get('timeoutMs', 30000)
            if not isinstance(command, str) or not command or not isinstance(timeout, (int, float)) or not 0 < timeout <= 3600000:
                error('Invalid command request')
                return
            # Only token holders compete for slots; an unauthenticated socket
            # must not be able to starve Desktop's commands.
            acquired = slots.acquire(timeout=min(SLOT_WAIT_SECONDS, timeout / 1000))
            if not acquired:
                error('Too many concurrent remote commands')
                return
            # The input loop would kill a command for a departed client anyway;
            # checking first keeps it from starting at all.
            if client_gone(sock):
                return
            with active_lock:
                if closing.is_set():
                    return
                proc = subprocess.Popen(command, shell=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
                commands.add(proc)
            sock.settimeout(None)
            def input_loop():
                ended = False
                try:
                    while True:
                        kind, data = receive(sock)
                        if kind == 1 and not ended:
                            ended = True
                            proc.stdin.close()
                        elif kind == 0 and not ended:
                            proc.stdin.write(data)
                            proc.stdin.flush()
                        else:
                            raise ValueError('Invalid input frame')
                except (OSError, EOFError, ValueError):
                    terminate(proc)
            def output_loop(pipe, kind):
                try:
                    while True:
                        data = pipe.read1(MAX_FRAME)
                        if not data:
                            return
                        send(kind, data)
                except OSError:
                    terminate(proc)
            threading.Thread(target=input_loop, daemon=True).start()
            outputs = [threading.Thread(target=output_loop, args=(proc.stdout, 2), daemon=True), threading.Thread(target=output_loop, args=(proc.stderr, 3), daemon=True)]
            for thread in outputs:
                thread.start()
            timed_out = False
            try:
                proc.wait(timeout=timeout / 1000)
            except subprocess.TimeoutExpired:
                timed_out = True
                terminate(proc)
                proc.wait()
            for thread in outputs:
                thread.join(timeout=5)
            send(4, json.dumps({'exitCode': proc.returncode, 'timedOut': timed_out}).encode())
        except (OSError, EOFError, ValueError, TypeError):
            pass
        finally:
            terminate(proc)
            if proc is not None:
                proc.wait()
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            sock.close()
            with active_lock:
                active.discard(sock)
                commands.discard(proc)
            if acquired:
                slots.release()

class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False
    # At least as deep as the slot count above, because the two have to agree.
    # socketserver defaults this to 5, so a bridge that advertises 16
    # concurrent commands could only absorb 5 pending connects: Desktop
    # dispatching a batch would overflow the accept backlog and the kernel
    # would reset the overflow, surfacing as ECONNRESET on a command the
    # caller never got to send. Only reproducible when the accept loop is
    # starved of CPU, which is why it read as a flaky test.
    request_queue_size = 64
    def handle_error(self, request, client_address):
        pass

server = Server(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
def stop(signum, frame):
    raise SystemExit(0)
# The kernel may hand SIGTERM/SIGHUP to any server thread, which leaves a
# blocking stdin read in the main thread uninterrupted and the handler unrun.
# Waiting on a wakeup pipe as well guarantees the main thread notices.
wake_read, wake_write = os.pipe()
os.set_blocking(wake_read, False)
os.set_blocking(wake_write, False)
try:
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, stop)
    signal.set_wakeup_fd(wake_write)
    print(sys.argv[1] + ':' + json.dumps({'port': server.server_address[1], 'token': TOKEN}), flush=True)
    stdin = sys.stdin.fileno()
    while True:
        readable, _, _ = select.select([stdin, wake_read], [], [])
        if wake_read in readable:
            try:
                os.read(wake_read, 512)
            except BlockingIOError:
                pass
        if stdin in readable and not os.read(stdin, 4096):
            break
finally:
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, signal.SIG_IGN)
    signal.set_wakeup_fd(-1)
    closing.set()
    with active_lock:
        remaining = list(commands)
        sockets = list(active)
    for proc in remaining:
        terminate(proc)
    for sock in sockets:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        sock.close()
    server.shutdown()
    server.server_close()
    for proc in remaining:
        proc.wait()
`;
