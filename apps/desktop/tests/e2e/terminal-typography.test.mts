import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const desktop = new URL("../../", import.meta.url);
const fixtures = new URL("./fixtures/", import.meta.url);
const require = createRequire(import.meta.url);

test(
  "terminal commands and ANSI output keep literal glyphs without changing prose typography",
  {
    timeout: 60_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cairnly-terminal-typography-"));
    let child: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    });
    await build({
      configFile: false,
      root: fileURLToPath(desktop),
      resolve: {
        alias: {
          "@": fileURLToPath(new URL("src/renderer/src/", desktop)),
          "@shared": fileURLToPath(new URL("src/shared/", desktop)),
        },
      },
      define: { "process.env.NODE_ENV": '"test"' },
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: fileURLToPath(
            new URL("terminal-typography-renderer.tsx", fixtures),
          ),
          formats: ["iife"],
          name: "TerminalTypography",
          fileName: () => "renderer.js",
        },
        rollupOptions: {
          output: {
            assetFileNames: (asset) =>
              asset.name?.endsWith(".css") ? "renderer.css" : "[name][extname]",
            // Only the host transport is inert; render real components and their store.
            banner: `window.electronAPI = {
          onHostMessage: listener => {
            listener({ type: 'statePatch', patch: {
              workspaceRuntimeUrls: { terminal_typography_workspace: 'http://127.0.0.1:1' },
            } });
            return () => {};
          },
          onDesktopState: () => () => {},
          sendMessage: message => {
            if (message.type !== 'ready') throw new Error('Unexpected host request');
          },
        };`,
          },
        },
      },
      plugins: [tailwindcss(), react()],
      logLevel: "warn",
    });
    await copyFile(
      require.resolve('@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2'),
      join(root, 'delayed-terminal-font.woff2'),
    );
    await writeFile(
      join(root, "index.html"),
      `<!doctype html><html><head>
    <style>@font-face { font-family: 'Delayed Terminal Mono'; font-weight: 100 900; font-display: swap; src: url('delayed-terminal-font.woff2'); }</style>
    <link rel="stylesheet" href="renderer.css"></head><body style="background:hsl(var(--background))">
    <div id="root" style="max-width:760px;margin:24px auto"></div>
    <script src="renderer.js"></script></body></html>`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(
      require("electron") as string,
      [
        fileURLToPath(new URL("terminal-typography-electron.cjs", fixtures)),
        root,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout!.on("data", (data) => {
      output += data;
    });
    child.stderr!.on("data", (data) => {
      output += data;
    });
    const deadline = setTimeout(() => child!.kill("SIGKILL"), 45_000);
    t.after(() => clearTimeout(deadline));
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, `${output}\nElectron exit signal: ${signal}`);
    assert.match(output, /"ok":true/);
  },
);
