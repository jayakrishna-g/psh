import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';

let windowsFixture: string | undefined;
after(() => {
  if (windowsFixture) rmSync(dirname(windowsFixture), { recursive: true, force: true });
});

/** Real executable at the subprocess boundary, without downloading tools. */
export function writeVersionCommand(path: string, version: string, help = ''): string {
  mkdirSync(dirname(path), { recursive: true });
  if (process.platform !== 'win32') {
    writeFileSync(path, `#!/bin/sh\nif [ "$1" = "tool" ]; then printf '%s\\n' '${help}'; else printf '%s\\n' '${version}'; fi\n`);
    chmodSync(path, 0o755);
    return path;
  }
  if (!windowsFixture) {
    const root = mkdtempSync(join(tmpdir(), 'cairnly native command-'));
    windowsFixture = join(root, 'command.exe');
    const source = join(root, 'command.cs');
    writeFileSync(source, `using System; using System.IO; using System.Reflection;
class Command { static int Main(string[] args) {
  var exe = Assembly.GetExecutingAssembly().Location;
  if (args.Length == 1 && args[0] == "--version") { Console.WriteLine(File.ReadAllText(exe + ".version")); return 0; }
  if (args.Length == 3 && args[0] == "tool" && args[1] == "install" && args[2] == "--help") { Console.WriteLine(File.ReadAllText(exe + ".help")); return 0; }
  return 2;
} }`);
    const compiler = ['Framework64', 'Framework'].map(arch => join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', arch, 'v4.0.30319', 'csc.exe')).find(existsSync);
    assert.ok(compiler, 'Windows executable fixtures require the .NET Framework C# compiler');
    const result = spawnSync(compiler, ['/nologo', '/target:exe', `/out:${windowsFixture}`, source], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  }
  const executable = `${path}.exe`;
  copyFileSync(windowsFixture, executable);
  writeFileSync(`${executable}.version`, version);
  writeFileSync(`${executable}.help`, help);
  return executable;
}
