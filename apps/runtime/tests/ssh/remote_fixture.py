"""Remote half of the opt-in SSH suite; all writes stay in its unique test root."""
from __future__ import annotations

import json
import os
import shlex
import signal
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
assert ROOT.name.startswith('.cairnly-ssh-e2e-'), ROOT


def environment():
    env = {k: v for k, v in os.environ.items() if not k.startswith(('CAIRNLY_', 'RUNTIME_', 'PYAPP'))
           and k not in ('DB_PATH', 'AUTH_PATH', 'LOCK_PATH', 'SCOPE_USER_ID')}
    config = json.loads((ROOT / 'config.json').read_text())
    env.update({
        'LOAD_INFRA_ENV': '0', 'DEV_MODE': 'true', 'PYTHONUNBUFFERED': '1',
        'PYTHONPATH': os.pathsep.join(map(str, (ROOT / 'bootstrap', ROOT / 'source', ROOT))),
        'SSH_E2E_ROOT': str(ROOT), 'DAEMON_CONTROL_TEST_ROOT': str(ROOT),
        'DAEMON_TEST_VERSION': config['version'], 'CAIRNLY_RUNTIME_VERSION': config['version'],
        'CAIRNLY_VARIANT_FILE': str(ROOT / 'variant.json'), 'CAIRNLY_DATA_DIR': str(ROOT / 'data'),
        'CAIRNLY_RUNTIME_HOME': str(ROOT / 'runtime'), 'CAIRNLY_LOG_DIR': str(ROOT / 'logs'),
        'DAEMON_TEST_AUTH_URL': 'http://127.0.0.1:' + (ROOT / 'auth-port').read_text(),
        # The loopback Supabase Auth is synthetic. Never rely on a packaged or
        # user-provided signing secret to exercise Runtime's signed requests.
        'CAIRNLY_MESH_SECRET': 'ssh-e2e-synthetic-mesh-secret',
    })
    return env


def auth_server():
    """A synthetic Supabase Auth: validates the SSH fixture's staged access tokens."""
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def _reply(self, status, payload=None):
            body = json.dumps(payload if payload is not None else {}).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == '/auth/v1/health':
                return self._reply(200, {'name': 'GoTrue'})
            token = self.headers.get('Authorization', '').removeprefix('Bearer ')
            user = ('different-user' if token == 'synthetic-other-user' else
                    'control-user' if token.startswith('synthetic-session-') else None)
            if self.path != '/auth/v1/user' or not user:
                return self._reply(401, {'msg': 'invalid JWT'})
            self._reply(200, {'id': user, 'email': 'ssh@example.invalid',
                              'user_metadata': {'full_name': 'SSH fixture user'}, 'app_metadata': {}})

        def do_POST(self):
            self.rfile.read(int(self.headers.get('Content-Length', '0')))
            # Sign-out succeeds; the runtime never refreshes a staged access token.
            self._reply(200 if self.path.startswith('/auth/v1/logout') else 404)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    (ROOT / 'auth-port').write_text(str(server.server_port))
    signal.signal(signal.SIGTERM, lambda *_args: sys.exit(0))
    server.serve_forever()


def setup(python):
    import psutil
    config = {'version': '26.909.0-beta.27', 'python': python}
    (ROOT / 'config.json').write_text(json.dumps(config))
    (ROOT / 'variant.json').write_text(json.dumps({
        'variant': 'beta', 'dataDir': ROOT.name[1:], 'appName': 'Cairnly SSH E2E',
        'appId': 'com.cairnly.ssh.e2e', 'runtimeCommand': 'cairnly-local-runtime-ssh-e2e',
        'cliCommand': 'cairnly-ssh-e2e', 'cliPackageName': 'cairnly-cli-beta', 'electronUpdateChannel': 'beta',
    }))
    # Packaged release settings intentionally override environment variables.
    # This private source overlay must not inherit production identity/secrets.
    (ROOT / 'source/local_runtime/_embedded_release.py').write_text(
        'EMBEDDED_RELEASE_CONFIG = {}\nEMBEDDED_VARIANT = {}\n'
    )
    (ROOT / 'bootstrap').mkdir()
    (ROOT / 'bootstrap/sitecustomize.py').write_text(
        'import os, local_runtime, cairnly_sdk\n'
        'from pathlib import Path\n'
        "source = Path(os.environ['SSH_E2E_ROOT']) / 'source'\n"
        'assert Path(local_runtime.__file__).is_relative_to(source)\n'
        'assert Path(cairnly_sdk.__file__).is_relative_to(source)\n'
        'from daemon_fixture import configure_process, get_cli, set_cli\n'
        "command = get_cli('_runtime_command_args')\nconfigure_process()\nset_cli('_runtime_command_args', command)\n"
        # The process fixture also supports legacy file auth. SSH staging uses
        # the production default SQL auth store, so keep that default here.
        "isolated = get_cli('RuntimeSettings')\n"
        'def settings(**kwargs):\n'
        '    value = isolated(**kwargs)\n    value.auth_path = None\n    return value\n'
        "set_cli('RuntimeSettings', settings)\n"
    )
    with (ROOT / 'auth-server.log').open('wb') as log:
        child = subprocess.Popen([python, str(Path(__file__)), 'auth-server'], stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=log, start_new_session=True)
    process = psutil.Process(child.pid)
    (ROOT / 'auth-process.json').write_text(json.dumps({'pid': child.pid, 'started': process.create_time()}))
    for _ in range(100):
        if (ROOT / 'auth-port').exists():
            break
        assert child.poll() is None, 'test auth service exited'
        time.sleep(.05)
    else:
        raise AssertionError('test auth service did not start')
    launcher = ROOT / 'runtime/bin/cairnly-local-runtime-ssh-e2e'
    launcher.parent.mkdir(parents=True)
    launcher.write_text('#!/bin/sh\nexec ' + shlex.join([python, str(Path(__file__)), 'cli']) + ' "$@"\n')
    launcher.chmod(0o700)
    (ROOT / 'runtime/current-runtime').write_text(config['version'] + '\nlinux-x64\n')
    (ROOT / 'project').mkdir()
    print(json.dumps({'root': str(ROOT), 'version': config['version'],
                      'variant': json.loads((ROOT / 'variant.json').read_text())}))


def cleanup():
    import psutil
    for lock in (ROOT / 'runtime').glob('instances/*/runtime.lock'):
        record = json.loads(lock.read_text())
        assert Path(record['db_path']).resolve().is_relative_to(ROOT)
        try:
            process = psutil.Process(record['pid'])
            if process.create_time() == record.get('process_started_at'):
                process.terminate()
                try:
                    process.wait(timeout=8)
                except psutil.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        except psutil.NoSuchProcess:
            pass
    record = json.loads((ROOT / 'auth-process.json').read_text())
    try:
        process = psutil.Process(record['pid'])
        if process.create_time() == record['started']:
            process.terminate()
            process.wait(timeout=5)
    except psutil.NoSuchProcess:
        pass
    print(json.dumps({'ok': True, 'root': str(ROOT)}))


def seed_project():
    """Only the Desktop consumer case needs a private Git repository."""
    project = ROOT / 'project'
    assert project.resolve().is_relative_to(ROOT)
    (project / 'fixture.txt').write_text('Synthetic SSH file fixture\n', encoding='utf-8')
    hooks = ROOT / 'empty-hooks'
    hooks.mkdir()
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
    subprocess.run(['git', '-c', 'init.defaultBranch=ssh-fixture', 'init', str(project)],
                   env=env, capture_output=True, check=True)
    for key, value in (('core.hooksPath', str(hooks)), ('core.fsmonitor', 'false')):
        subprocess.run(['git', '-C', str(project), 'config', key, value],
                       env=env, capture_output=True, check=True)
    print(json.dumps({'ok': True}))


if __name__ == '__main__':
    action = sys.argv[1]
    if action == 'setup':
        setup(sys.executable)
    elif action == 'auth-server':
        auth_server()
    elif action == 'cli':
        python = json.loads((ROOT / 'config.json').read_text())['python']
        os.execve(python, [python, '-m', 'local_runtime', *sys.argv[2:]], environment())
    elif action == 'cleanup':
        cleanup()
    elif action == 'seed-project':
        seed_project()
