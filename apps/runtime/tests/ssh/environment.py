"""Opt-in test deployment through real OpenSSH, without changing installed Cairnly."""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shlex
import subprocess
import sys
import zipfile
from pathlib import Path


class SSHEnvironment:
    def __init__(self):
        assert os.environ.get('CAIRNLY_RUN_SSH_E2E') == '1', 'SSH E2E requires explicit opt-in'
        self.target = os.environ['CAIRNLY_SSH_E2E_TARGET']
        self.identity = os.environ['CAIRNLY_SSH_E2E_IDENTITY']
        self.python = os.environ['CAIRNLY_SSH_E2E_REMOTE_PYTHON']
        self.port = int(os.environ.get('CAIRNLY_SSH_E2E_PORT', '22'))
        assert 1 <= self.port <= 65535, 'SSH E2E port must be between 1 and 65535'
        self.base = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                     '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
                     '-i', self.identity]
        # Preserve SSH config aliases unless the fixture explicitly sets a port.
        if 'CAIRNLY_SSH_E2E_PORT' in os.environ:
            self.base.extend(['-p', str(self.port)])
        runtime = Path(__file__).resolve().parents[2]
        # Use the release packager's bundle validation and hashes, without
        # running a build hook that could embed hosted credentials.
        spec = importlib.util.spec_from_file_location('ssh_e2e_bundle_build', runtime / 'runtime_bundle_build.py')
        assert spec and spec.loader
        bundle_build = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = bundle_build
        spec.loader.exec_module(bundle_build)
        bundled = bundle_build.prepare_runtime_bundle(bundle_build.find_runtime_bundle_data_root(runtime))
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
            for package in (runtime / 'local_runtime', runtime / 'cairnly_runtime',
                            runtime.parents[1] / 'packages/cairnly-sdk/cairnly_sdk'):
                for source in sorted(package.rglob('*')):
                    relative = source.relative_to(package)
                    if (not source.is_file() or source.is_symlink()
                            or any(part.startswith('.') or part == '__pycache__' for part in relative.parts)
                            or source.suffix in ('.pyc', '.pyo') or source.name == '_embedded_release.py'):
                        continue
                    z.write(source, 'source/' + package.name + '/' + relative.as_posix())
            bundle_root = 'source/local_runtime/_bundled_data/'
            z.writestr(bundle_root + 'manifest.json', json.dumps(bundled.manifest))
            for resource in bundled.files:
                z.write(resource.source, bundle_root + resource.destination)
            z.write(runtime / 'tests/runtime/_daemon_control_process.py', 'daemon_fixture.py')
            z.write(Path(__file__).with_name('remote_fixture.py'), 'remote_fixture.py')
        deploy = '''import io,pathlib,sys,tempfile,zipfile
root=pathlib.Path(tempfile.mkdtemp(prefix='.cairnly-ssh-e2e-',dir=pathlib.Path.home()))
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    for name in z.namelist(): assert (root/name).resolve().is_relative_to(root.resolve())
    z.extractall(root)
print(root)
'''
        result = self.exec('python3 -c ' + shlex.quote(deploy), input=archive.getvalue())
        self.root = result.stdout.decode().strip()
        assert Path(self.root).name.startswith('.cairnly-ssh-e2e-') and '\n' not in self.root
        # The installed PyApp environment can be restored by the real Desktop
        # while a test is running. Copy it before use; never share mutable
        # interpreter files or write into the user's installed environment.
        snapshot = f'''import pathlib,shutil,subprocess,time
source=pathlib.Path({self.python!r}).parent.parent
destination=pathlib.Path({self.root!r})/'python'
for attempt in range(3):
    try:
        shutil.copytree(source,destination)
        result=subprocess.run([str(destination/'bin/python'),'-c','import encodings,psutil,local_runtime'],capture_output=True)
        if result.returncode == 0: break
    except (OSError,shutil.Error): pass
    shutil.rmtree(destination,ignore_errors=True)
    time.sleep(1)
else: raise RuntimeError('Could not snapshot the remote test interpreter')
'''
        self.exec('python3 -c ' + shlex.quote(snapshot), timeout=120)
        self.python = self.root + '/python/bin/python'
        self.info = self.support('setup')

    def exec(self, command, *, input=None, timeout=60, check=True):
        result = subprocess.run([*self.base, self.target, command], input=input, capture_output=True, timeout=timeout)
        if check and result.returncode:
            raise AssertionError(f'SSH command failed ({result.returncode}): {result.stderr.decode(errors="replace")}')
        return result

    def support(self, action):
        result = self.exec(shlex.join([self.python, self.root + '/remote_fixture.py', action]))
        return json.loads(result.stdout)

    def command(self, *args):
        return shlex.join([self.python, self.root + '/remote_fixture.py', 'cli', *args])

    def cli(self, *args, token=None, check=True):
        result = self.exec(self.command(*args, '--user-id', 'control-user', '--json'),
                           input=token.encode() if token is not None else None, check=False)
        if check:
            assert result.returncode == 0, result.stderr.decode(errors='replace')
        # Daemon commands emit their structured result on stdout even for
        # failures; auth-input validation also supports stderr refusals.
        streams = (result.stdout, result.stderr) if result.returncode == 0 else (result.stderr, result.stdout)
        payload = next((json.loads(line) for stream in streams
                        for line in reversed(stream.decode().splitlines()) if line.startswith('{')), None)
        assert isinstance(payload, dict), 'missing structured CLI response'
        if token:
            assert token.encode() not in result.stdout + result.stderr, 'session token leaked into CLI output'
        return result, payload

    def python_code(self, code):
        return self.exec(shlex.join([self.python, '-c', code]))

    def close(self):
        result = self.support('cleanup')
        self.exec('python3 -c ' + shlex.quote(
            f'import pathlib,shutil; root=pathlib.Path({self.root!r}); '
            'assert root.name.startswith(".cairnly-ssh-e2e-"); shutil.rmtree(root/"python",ignore_errors=True)'))
        return result


if __name__ == '__main__':
    env = SSHEnvironment()
    print(json.dumps({**env.info, 'target': env.target, 'port': env.port, 'identity': env.identity, 'python': env.python}))
