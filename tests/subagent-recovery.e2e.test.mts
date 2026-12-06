import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { startPythonServer } from "./fixtures/python-server.mjs";
import { networkProxy } from "./fixtures/network-proxy.mjs";

const fixtures = new URL("./fixtures/", import.meta.url);
const desktop = new URL("../apps/desktop/", import.meta.url);
const electron = createRequire(new URL("package.json", desktop))(
  "electron",
) as string;

for (const scenario of ["subagent-recover", "subagent-stop"]) {
  test(
    `Electron delegated task: ${scenario}`,
    { timeout: 90_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "cairnly-subagent-recovery-"));
      let child: ReturnType<typeof spawn> | undefined;
      const runtime = await startPythonServer(
        t,
        new URL(
          "../apps/runtime/tests/integration/socket_runtime_fixture.py",
          import.meta.url,
        ),
        { CAIRNLY_RECONNECT_TEST_ROOT: root },
      );
      const network = await networkProxy(t, runtime.url);
      const provider = await networkProxy(t, runtime.url);
      t.after(async () => {
        if (
          child?.pid &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      });
      await runtime.request(`/seed/${scenario}`, {
        subagent_model_url: provider.url,
      });
      await build({
        entryPoints: [
          fileURLToPath(new URL("reconnect-renderer.tsx", fixtures)),
        ],
        outfile: join(root, "renderer.js"),
        bundle: true,
        platform: "browser",
        format: "iife",
        tsconfig: fileURLToPath(new URL("tsconfig.json", desktop)),
        nodePaths: [fileURLToPath(new URL("../node_modules", desktop))],
        define: {
          "process.env.NODE_ENV": '"test"',
          "import.meta.env": "{}",
          TEST_CONFIG: JSON.stringify({
            url: network.url,
            chatId: scenario,
            subagents: true,
            ...runtime.info,
          }),
        },
        // KaTeX's stylesheet, reached through the rendered Markdown, pulls in fonts this test never draws.
        loader: { ".svg": "dataurl", ".png": "dataurl", ".ttf": "empty", ".woff": "empty", ".woff2": "empty" },
        logLevel: "warning",
      });
      await copyFile(
        new URL("reconnect-renderer.html", fixtures),
        join(root, "index.html"),
      );
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      child = spawn(
        electron,
        [
          fileURLToPath(new URL("reconnect-electron.cjs", fixtures)),
          root,
          scenario,
        ],
        { env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
      );
      let output = "";
      child.stdout!.on("data", (data) => {
        output += data;
      });
      child.stderr!.on("data", (data) => {
        output += data;
      });
      child.on(
        "message",
        async (message: { id: number; operation: string }) => {
          let result: unknown;
          if (message.operation === "provider-offline") {
            provider.disconnect();
            result = true;
          }
          if (message.operation === "provider-online") {
            provider.reconnect();
            result = true;
          }
          if (message.operation === "disconnect") {
            network.disconnect();
            result = true;
          }
          if (message.operation === "reconnect") {
            network.reconnect();
            result = true;
          }
          if (message.operation === "state")
            result = await runtime.request(`/state/${scenario}`);
          if (message.operation === "finish")
            result = await runtime.request(`/control/${scenario}`, {
              finish: true,
            });
          if (child!.connected) child!.send({ id: message.id, result });
        },
      );
      const [code] = await once(child, "exit");
      assert.equal(code, 0, output);
      assert.match(output, /"ok":true/);
    },
  );
}
