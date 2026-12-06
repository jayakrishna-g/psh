"""Real SSH CLI coverage. Set the documented CAIRNLY_SSH_E2E_* opt-in variables."""
from __future__ import annotations

import json
import os
import select
import socket
import subprocess
import time
from contextlib import contextmanager

import httpx
import pytest

from .environment import SSHEnvironment

pytestmark = pytest.mark.skipif(os.environ.get('CAIRNLY_RUN_SSH_E2E') != '1', reason='requires approved external SSH host')


@pytest.fixture
def remote():
    env = SSHEnvironment()
    try:
        yield env
    finally:
        assert env.close()['ok']


@contextmanager
def tunnel(remote, port):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        local_port = sock.getsockname()[1]
    child = subprocess.Popen([*remote.base, '-o', 'ExitOnForwardFailure=yes', '-N', '-L',
                              f'127.0.0.1:{local_port}:127.0.0.1:{port}', remote.target],
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        with httpx.Client(base_url=f'http://127.0.0.1:{local_port}', trust_env=False, timeout=5) as client:
            for _ in range(100):
                try:
                    response = client.get('/health')
                    if response.status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                assert child.poll() is None, 'SSH tunnel exited'
                time.sleep(.1)
            else:
                raise AssertionError('SSH tunnel did not become available')
            yield client
    finally:
        child.terminate()
        child.communicate(timeout=10)


def watch_result(child):
    child.stdin.write(b'\n')
    child.stdin.flush()
    assert select.select([child.stdout], [], [], 15)[0], 'status watch did not respond over SSH'
    return json.loads(child.stdout.readline())


def test_auth_stdin_status_watch_restart_and_disconnect(remote):
    for value, code in ((b'', 'session_token_required'), (b'\xff', 'session_token_must_be_utf8'),
                        (b'x' * (64 * 1024 + 1), 'session_token_too_large')):
        denied = remote.exec(remote.command('stage-auth', '--json', '--user-id', 'control-user'),
                             input=value, check=False)
        assert denied.returncode == 2 and json.loads(denied.stderr)['error'] == code
    # Shell syntax must remain opaque stdin bytes, never argv/code. (The token is
    # a Supabase access token sent in an Authorization header, so it is ASCII.)
    token = 'synthetic-session-one-$(touch ' + remote.root + '/must-not-exist)'
    _, staged = remote.cli('stage-auth', token=token)
    assert staged['ok'] and not staged['reloaded']
    _, first = remote.cli('remote-up', '--timeout', '35')
    watcher = subprocess.Popen([*remote.base, remote.target, remote.command(
        'status', '--watch', '--json', '--user-id', 'control-user')],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        initial = watch_result(watcher)
        assert initial['ready'] and initial['pid'] == first['pid']
        with tunnel(remote, first['port']) as client:
            headers = {'Authorization': 'Bearer ' + first['token']}
            assert client.get('/api/workspaces').status_code == 401
            who = client.get('/api/auth/whoami?force=true', headers=headers)
            assert who.status_code == 200 and who.json()['id'] == 'control-user', who.text
            _, staged = remote.cli('stage-auth', token='synthetic-session-two')
            assert staged['reloaded']
            assert client.get('/api/auth/whoami?force=true', headers=headers).json()['id'] == 'control-user'
        _, restarted = remote.cli('restart', '--timeout', '35')
        observed = watch_result(watcher)
        assert observed['ready'] and observed['pid'] == restarted['pid'] != first['pid']
        assert observed['token'] == restarted['token'] != first['token']
        watcher.stdin.close()
        watcher.stdin = None
        stdout, stderr = watcher.communicate(timeout=15)
        assert watcher.returncode == 0 and not stdout, stderr.decode()
        assert remote.cli('status')[1]['pid'] == restarted['pid'], 'monitor EOF must not stop daemon'
        invalid = remote.exec(remote.command('status', '--watch', '--json', '--user-id', 'control-user'),
                              input=b'not-an-empty-line\n', check=False)
        assert invalid.returncode == 2 and not invalid.stdout
        remote.python_code(f'from pathlib import Path; assert not Path({remote.root!r}, "must-not-exist").exists()')
        assert remote.cli('stop')[1] == {'ok': True}
        assert not remote.cli('status')[1]['running']
        assert remote.cli('stop')[1] == {'ok': True}
    finally:
        if watcher.poll() is None:
            watcher.kill()
        watcher.communicate(timeout=5)


def test_auth_upgrade_and_concurrent_start_over_separate_ssh_channels(remote):
    config = remote.root + '/config.json'
    remote.python_code(f'import json; from pathlib import Path; p=Path({config!r}); c=json.loads(p.read_text()); c["version"]="26.909.0-beta.23"; p.write_text(json.dumps(c))')
    _, old = remote.cli('ensure', '--timeout', '35')
    remote.python_code(f'import json; from pathlib import Path; p=Path({config!r}); c=json.loads(p.read_text()); c["version"]="26.909.0-beta.27"; p.write_text(json.dumps(c))')
    assert remote.cli('stage-auth', token='synthetic-session-upgrade')[1]['reloaded']
    children = [subprocess.Popen([*remote.base, remote.target, remote.command(
        command, '--timeout', '35', '--json', '--user-id', 'control-user')],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE) for command in ('ensure', 'remote-up')]
    try:
        payloads = []
        for child in children:
            stdout, stderr = child.communicate(timeout=60)
            assert child.returncode == 0, stderr.decode()
            payloads.append(json.loads(stdout))
        assert {p['version'] for p in payloads} == {'26.909.0-beta.27'}
        assert len({p['pid'] for p in payloads}) == 1 and payloads[0]['pid'] != old['pid']
        assert sorted(p['already_running'] for p in payloads) == [False, True]
        assert payloads[0]['token'] == payloads[1]['token'] != old['token']
        remote.python_code(f'import psutil; p={old["pid"]}; assert not psutil.pid_exists(p) or psutil.Process(p).status()==psutil.STATUS_ZOMBIE')
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)


def test_direct_serve_foreground_detached_and_reload_over_ssh(remote):
    # Direct foreground serving holds this SSH channel until Runtime stop.
    output = open(os.devnull, 'wb')
    child = subprocess.Popen([*remote.base, remote.target, remote.command(
        'serve', '--require-auth', '--user-id', 'control-user')], stdout=output, stderr=output)
    try:
        for _ in range(25):
            _, status = remote.cli('status')
            if status.get('ready'):
                break
            assert child.poll() is None, 'foreground serve exited'
            time.sleep(.2)
        else:
            raise AssertionError('foreground serve not ready')
        assert status['token'] and child.poll() is None
        assert remote.cli('ensure', '--timeout', '5')[1]['pid'] == status['pid']
        assert remote.cli('stop')[1]['ok']
        assert child.wait(timeout=15) == 0
    finally:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=5)
        output.close()
    result = remote.exec(remote.command('serve', '--require-auth', '--print-port-and-detach', '--user-id', 'control-user'))
    detached = json.loads(result.stdout)
    _, ready = remote.cli('ensure', '--timeout', '35')
    assert ready['pid'] == detached['pid'] and ready['token'] == detached['token']
    assert remote.cli('stop')[1]['ok']
    # Development reload uses the same controller, even through SSH.
    _, reload = remote.cli('ensure', '--reload', '--timeout', '35')
    assert reload['ready'] and reload['token']
    assert remote.cli('stop')[1]['ok']
    invalid = remote.exec(remote.command('serve', '--reload', '--print-port-and-detach'), check=False)
    assert invalid.returncode == 2 and b'incompatible' in invalid.stderr


def test_explicit_database_rebuild_preserves_and_recovers_chat_over_ssh(remote):
    assert remote.cli('stage-auth', token='synthetic-session-rebuild')[1]['ok']
    _, first = remote.cli('remote-up', '--timeout', '35')
    with tunnel(remote, first['port']) as client:
        headers = {'Authorization': 'Bearer ' + first['token']}
        assert client.get('/api/auth/whoami?force=true', headers=headers).json()['id'] == 'control-user'
        response = client.post('/api/workspaces', json={'workspace_root': remote.root + '/project'}, headers=headers)
        assert response.status_code == 200, response.text
        workspace = response.json()
        response = client.post(f'/api/workspaces/{workspace["workspace_id"]}/chats', json={'title': 'SSH rebuild preservation'}, headers=headers)
        assert response.status_code == 200, response.text
        chat = response.json()
    request = {'owner_user_id': 'control-user', 'workspaces': [{
        'workspace_id': workspace['workspace_id'], 'workspace_root': remote.root + '/project'}]}
    path = remote.root + '/rebuild-request.json'
    transcript = remote.root + '/data/control-user/workspaces/' + workspace['workspace_id'] + '/chats/' + chat['chat_id'] + '/segment-000.jsonl'
    def digest():
        return remote.python_code(f'import hashlib; from pathlib import Path; print(hashlib.sha256(Path({transcript!r}).read_bytes()).hexdigest())').stdout
    original = digest()
    remote.python_code(f'from pathlib import Path; Path({path!r}).write_text({json.dumps(request)!r})')
    denied, failure = remote.cli('rebuild-database', '--request', path, check=False)
    assert denied.returncode == 2 and failure['error'] == 'confirmation_required'
    assert remote.cli('status')[1]['pid'] == first['pid']
    # Confirmation is for this synthetic fixture only; the real DB is inaccessible to it.
    _, rebuilt = remote.cli('rebuild-database', '--request', path, '--confirm-data-loss')
    assert rebuilt['recovered_chat_count'] == 1 and rebuilt['recovered_workspace_count'] == 1
    assert rebuilt['preserved_database_path'].startswith(remote.root + '/')
    assert digest() == original
    _, ready = remote.cli('remote-up', '--timeout', '35')
    with tunnel(remote, ready['port']) as client:
        # Rebuild intentionally preserves SQL-only credentials in the backup;
        # the fresh database requires login/auth staging again.
        headers = {'Authorization': 'Bearer ' + ready['token']}
        assert client.get('/api/auth/whoami?force=true', headers=headers).status_code == 401
        assert remote.cli('stage-auth', token='synthetic-session-rebuilt')[1]['ok']
        assert client.get('/api/auth/whoami?force=true', headers=headers).json()['id'] == 'control-user'
        response = client.get(f'/api/workspaces/{workspace["workspace_id"]}/chats', headers={'Authorization': 'Bearer ' + ready['token']})
        assert response.status_code == 200, response.text
        assert response.json()[0]['chat_id'] == chat['chat_id']
    assert digest() == original


def test_force_stop_checks_birth_identity_and_recovers_a_frozen_private_runtime(remote):
    assert remote.cli('stage-auth', token='synthetic-session-force-stop')[1]['ok']
    _, first = remote.cli('remote-up', '--timeout', '35')
    with tunnel(remote, first['port']) as client:
        headers = {'Authorization': 'Bearer ' + first['token']}
        assert client.get('/api/auth/whoami?force=true', headers=headers).json()['id'] == 'control-user'
        response = client.post('/api/workspaces', json={'workspace_root': remote.root + '/project'}, headers=headers)
        assert response.status_code == 200, response.text
        workspace = response.json()
        response = client.post(f'/api/workspaces/{workspace["workspace_id"]}/chats',
                               json={'title': 'Synthetic force-stop preservation'}, headers=headers)
        assert response.status_code == 200, response.text
        chat = response.json()
    transcript = (remote.root + '/data/control-user/workspaces/' + workspace['workspace_id']
                  + '/chats/' + chat['chat_id'] + '/segment-000.jsonl')

    def digest():
        return remote.python_code(f'import hashlib; from pathlib import Path; '
                                  f'print(hashlib.sha256(Path({transcript!r}).read_bytes()).hexdigest())').stdout

    original = digest()
    # Suspend only the process this private fixture just created. Validate its
    # executable/root and birth identity before signalling; never freeze an
    # installed daemon, an arbitrary PID, or another user's process.
    identity = json.loads(remote.python_code(
        f'import json,psutil; p=psutil.Process({first["pid"]}); '
        f'assert any(arg.startswith({remote.root!r} + "/") for arg in p.cmdline()); '
        'started=p.create_time(); p.suspend(); '
        'print(json.dumps({"pid":p.pid,"started":started}))'
    ).stdout)
    arguments = ('--force', '--expected-pid', str(identity['pid']), '--expected-started-at')
    denied, failure = remote.cli('stop', *arguments, str(identity['started'] + 1), check=False)
    assert denied.returncode == 3 and failure['error'] == 'runtime_stop_target_changed'
    remote.python_code(f'import psutil; p=psutil.Process({identity["pid"]}); '
                       f'assert p.create_time()=={identity["started"]!r}; assert p.status()==psutil.STATUS_STOPPED')
    assert digest() == original

    assert remote.cli('stop', *arguments, str(identity['started']))[1] == {'ok': True}
    remote.python_code(f'import psutil; p={identity["pid"]}; '
                       'assert not psutil.pid_exists(p) or psutil.Process(p).status()==psutil.STATUS_ZOMBIE')
    _, ready = remote.cli('remote-up', '--timeout', '35')
    assert ready['pid'] != first['pid'] and ready['token'] != first['token']
    with tunnel(remote, ready['port']) as client:
        headers = {'Authorization': 'Bearer ' + ready['token']}
        assert client.get('/api/auth/whoami?force=true', headers=headers).json()['id'] == 'control-user'
        response = client.get(f'/api/workspaces/{workspace["workspace_id"]}/chats', headers=headers)
        assert response.status_code == 200, response.text
        assert response.json()[0]['chat_id'] == chat['chat_id']
    assert digest() == original
