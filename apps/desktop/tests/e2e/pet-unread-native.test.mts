import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const desktop = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = join(desktop, "tests/e2e/fixtures");
const require = createRequire(import.meta.url);

// Catches mismatched preload payloads, native sender rejection of legitimate
// windows, and lost/read-revived cursors that mocks of Electron cannot expose.
test(
  "real native Pet unread delivery survives Main closing and account roundtrips",
  { timeout: 100_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cairnly-pet-unread-native-"));
    let child: ReturnType<typeof spawn> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    t.after(async () => {
      if (deadline) clearTimeout(deadline);
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      // Only the mkdtemp-owned synthetic test profile/build is removed.
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(root, "out/renderer"), { recursive: true });
    await mkdir(join(root, "out/preload"), { recursive: true });
    await Promise.all([
      build({
        entryPoints: [join(fixtures, "pet-unread-electron.ts")],
        outfile: join(root, "main.cjs"),
        bundle: true,
        platform: "node",
        format: "cjs",
        external: ["electron"],
        logLevel: "silent",
        // Dependencies resolve their native/optional modules relative to Desktop,
        // just as the existing Electron integration fixtures do.
        define: {
          "import.meta.url": JSON.stringify(
            pathToFileURL(join(desktop, "package.json")).href,
          ),
        },
      }),
      build({
        entryPoints: [join(desktop, "src/preload/index.ts")],
        outfile: join(root, "out/preload/index.js"),
        bundle: true,
        platform: "node",
        format: "cjs",
        external: ["electron"],
        logLevel: "silent",
      }),
      build({
        entryPoints: [join(fixtures, "pet-unread-renderer.ts")],
        outfile: join(root, "out/renderer/renderer.js"),
        bundle: true,
        platform: "browser",
        format: "iife",
        alias: {
          "@": join(desktop, "src/renderer/src"),
          "@shared": join(desktop, "src/shared"),
        },
        define: { "process.env.NODE_ENV": '"test"' },
        logLevel: "silent",
      }),
    ]);
    await writeFile(
      join(root, "out/renderer/index.html"),
      '<!doctype html><meta charset="utf-8"><title>Isolated Pet unread test</title><script src="renderer.js"></script>',
    );
    const env = { ...process.env, CAIRNLY_PET_UNREAD_TEST_ROOT: root };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;
    const launch = async (args: string[], checks: number) => {
      child = spawn(
        require("electron") as string,
        [join(root, "main.cjs"), ...args],
        {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout!.on("data", (data) => {
        output += data;
      });
      child.stderr!.on("data", (data) => {
        output += data;
      });
      const exited = once(child, "exit");
      const failed = once(child, "error").then(([error]) => {
        throw error;
      });
      deadline = setTimeout(() => child!.kill("SIGKILL"), 45_000);
      const [code, signal] = await Promise.race([exited, failed]);
      clearTimeout(deadline);
      assert.equal(code, 0, `${output}\nElectron exit signal: ${signal}`);
      const result = output
        .split("\n")
        .find((line) => line.startsWith('{"ok":true,'));
      assert.ok(result, output);
      assert.equal(JSON.parse(result).nativeChecks, checks);
      console.log(result);
    };
    await launch([], 6);
    // Relaunch the built fixture with the same isolated profile, not a preloaded
    // Javascript store or an already-running BrowserWindow.
    await launch(["--verify-restart"], 1);
  },
);
