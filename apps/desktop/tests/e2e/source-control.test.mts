import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const desktop = new URL("../../", import.meta.url);
const require = createRequire(import.meta.url);

test(
  "source control scopes repository actions, opens both index areas, renders graph and reports missing Git",
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cairnly-source-control-test-"));
    let child: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      if (child && child.exitCode === null) child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    });
    await build({
      configFile: false,
      root: fileURLToPath(desktop),
      logLevel: "warn",
      resolve: {
        alias: {
          "@": fileURLToPath(new URL("src/renderer/src", desktop)),
          "@shared": fileURLToPath(new URL("src/shared", desktop)),
        },
      },
      define: { "process.env.NODE_ENV": '"test"' },
      plugins: [tailwindcss(), 
        {
          name: "isolated-runtime-host",
          enforce: "pre",
          resolveId(id) {
            if (
              id.endsWith("/providers/host-state-provider") ||
              id.endsWith("/providers/host-state-provider.tsx")
            )
              return "\0fixture-host";
          },
          load(id) {
            if (id === "\0fixture-host")
              return 'export const useRuntimeUrlForWorkspace = () => "http://fixture.test";';
          },
        },
        react(),
      ],
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: fileURLToPath(
            new URL("./fixtures/source-control-renderer.tsx", import.meta.url),
          ),
          formats: ["iife"],
          name: "SourceControlTest",
          fileName: () => "renderer.js",
        },
        rollupOptions: {
          output: {
            assetFileNames: (asset) =>
              asset.name?.endsWith(".css") ? "renderer.css" : "[name][extname]",
          },
        },
      },
    });
    await writeFile(
      join(root, "index.html"),
      '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root" style="width:320px;height:800px"></div><script src="renderer.js"></script></body></html>',
    );
    await writeFile(
      join(root, "main.cjs"),
      `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    app.setPath('userData', ${JSON.stringify(join(root, "profile"))});
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const w = new BrowserWindow({ show: false, width: 340, height: 840, webPreferences: { backgroundThrottling: false } });
      const read = async text => { try { return await w.webContents.executeJavaScript(text, true); } catch (error) { console.error('Renderer script:', text); throw error; } };
      const errors = [];
      w.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const wait = async text => { const end = Date.now() + 10000; while (!await read(text)) { assert.ok(Date.now() < end, text + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 30)); } };
      const exists = label => wait('!!document.querySelector(' + JSON.stringify('[aria-label="' + label + '"]:not(:disabled)') + ')');
      const click = label => read('document.querySelector(' + JSON.stringify('[aria-label="' + label + '"]') + ').click()');
      const choose = async (label, option) => {
        await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === ' + JSON.stringify(label) + ').click();');
        await wait('!!document.querySelector("[role=menuitemradio]")');
        await read('Array.from(document.querySelectorAll("[role=menuitemradio]")).find(e => e.textContent.trim() === ' + JSON.stringify(option) + ').click()');
        await wait('!document.querySelector("[role=menuitemradio]")');
      };
      await w.loadFile(${JSON.stringify(join(root, "index.html"))});
      await wait('document.querySelectorAll("ol[aria-label] li").length === 4');
      assert.equal(await read('Array.from(document.querySelectorAll("section > button")).filter(e => e.getAttribute("aria-expanded") === "true").length'), 3);
      assert.equal(await read('document.body.textContent.includes("Unrelated branch work")'), false);
      await click('Current branch');
      await exists('Search branches');
      await read('var search = Array.from(document.querySelectorAll("input")).find(e => e.getAttribute("aria-label") === "Search branches"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(search, "feat"); search.dispatchEvent(new Event("input", { bubbles: true }));');
      await wait('document.querySelectorAll("[cmdk-item]:not([hidden])").length === 1');
      assert.equal(await read('document.querySelector("[cmdk-item]").textContent.trim()'), 'feature');
      await read('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));');
      await wait('!document.querySelector("[cmdk-input]")');
      await choose('History scope', 'All branches');
      await wait('document.body.textContent.includes("Unrelated branch work")');
      await choose('History scope', 'Auto');
      await wait('!document.body.textContent.includes("Unrelated branch work")');
      await read('window.sourceControlTest.setManyFiles(true)');
      await wait('document.querySelectorAll("[data-change-scroll] button").length > 100');
      const sectionLayout = await read('({ panel: document.querySelector("[data-git-panel]").getBoundingClientRect().toJSON(), history: document.querySelector("[data-git-history]").getBoundingClientRect().toJSON(), changes: Array.from(document.querySelectorAll("[data-change-scroll]")).map(e => ({ height: e.clientHeight, content: e.scrollHeight })) })');
      assert.ok(sectionLayout.history.top < sectionLayout.panel.bottom - 60, JSON.stringify(sectionLayout));
      assert.ok(sectionLayout.changes.every(e => e.height > 0 && e.content > e.height), JSON.stringify(sectionLayout));
      const headerTop = await read('document.querySelector("[data-commit-controls]").getBoundingClientRect().top');
      await read('document.querySelectorAll("[data-change-scroll]").forEach(e => e.scrollTop = 500)');
      assert.equal(await read('document.querySelector("[data-commit-controls]").getBoundingClientRect().top'), headerTop);
      assert.equal(await read('document.querySelector("[data-git-panel]").scrollTop'), 0);
      await read('document.getElementById("root").style.height = "480px"');
      assert.ok(await read('document.querySelector("[data-git-history]").getBoundingClientRect().bottom <= document.querySelector("[data-git-panel]").getBoundingClientRect().bottom + 1'));
      await read('document.querySelector("[data-git-history] > button").click()');
      assert.equal(await read('!!document.querySelector("[data-history-scroll]")'), false);
      await read('document.querySelector("[data-git-history] > button").click(); document.getElementById("root").style.height = "800px"');
      if (process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT) await fs.writeFile(process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT + '.large.png', (await w.webContents.capturePage()).toPNG());
      await read('window.sourceControlTest.setManyFiles(false)');
      await wait('document.querySelectorAll("[data-change-scroll] button").length < 30');
      await click('View changes as tree');
      await wait('Array.from(document.querySelectorAll("summary")).some(e => e.textContent.includes("src"))');
      await click('Open unstaged diff for src/app.ts');
      assert.equal(await read('window.sourceControlTest.opened.pop().path'), 'src/app.ts');
      await click('View changes as list');
      w.webContents.sendInputEvent({ type: 'mouseMove', x: 330, y: 820 });
      await read('document.activeElement.blur()');
      await wait('!Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Stage README.md").parentElement.parentElement.matches(":hover")');
      const actionLayout = await read('(() => { const actions = Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Stage README.md").parentElement; return { position: getComputedStyle(actions).position, background: getComputedStyle(actions).backgroundColor, width: actions.getBoundingClientRect().width }; })()');
      assert.equal(actionLayout.position, 'absolute', 'Hidden file actions must not reserve row width');
      assert.equal(actionLayout.background, 'rgba(0, 0, 0, 0)', 'Hover actions must not paint an empty background block');
      assert.ok(actionLayout.width > 0, JSON.stringify(actionLayout));
      const badgeBefore = await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Stage README.md").parentElement.nextElementSibling.getBoundingClientRect().x');
      await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Open unstaged diff for README.md").focus()');
      assert.equal(await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Stage README.md").parentElement.nextElementSibling.getBoundingClientRect().x'), badgeBefore);

      assert.equal(await read('getComputedStyle(Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Stage README.md").parentElement).display'), 'flex');
      assert.equal(await read('getComputedStyle(document.querySelector("ol[aria-label] button[aria-label^=Open]")).position'), 'absolute', 'History actions must not reserve row width');
      await read('document.querySelector("ol[aria-label] button").click()');
      await wait('!!document.querySelector("[data-commit-files]")');
      assert.equal(await read('!!document.querySelector("[data-commit-diff-workbench]")'), false);
      await click('Open commit diff for README.md');
      await wait('!!document.querySelector("[data-commit-diff-workbench]")');
      assert.equal(await read('!!document.querySelector("[role=dialog]")'), false);
      await wait('window.sourceControlTest.commitDiffs.length === 1');
      assert.deepEqual(await read('window.sourceControlTest.commitDiffs[0]'), { repository: 'frontend', commit: 'frontend-merge', path: 'README.md' });
      await wait('Array.from(document.querySelectorAll("diffs-container")).some(e => e.shadowRoot?.textContent.includes("new"))');
      await new Promise(resolve => setTimeout(resolve, 250));
      if (process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT) await fs.writeFile(process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT + '.commit.png', (await w.webContents.capturePage()).toPNG());
      await read('document.querySelector("[data-commit-diff-workbench] button[aria-pressed]").click()');
      assert.equal(await read('document.querySelector("[data-commit-diff-workbench] button[aria-pressed]").getAttribute("aria-pressed")'), 'true');
      await click('Close commit diff');
      await read('document.querySelector("ol[aria-label] button").click()');
      assert.equal(await read('!!document.querySelector("[data-commit-files]")'), false);
      await click('Open staged diff for README.md');
      await click('Open unstaged diff for README.md');
      assert.deepEqual(await read('window.sourceControlTest.opened.map(f => [f.repositoryPath, f.area])'), [['frontend', 'staged'], ['frontend', 'unstaged']]);
      if (process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT) await fs.writeFile(process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT, (await w.webContents.capturePage()).toPNG());
      assert.equal(await read('document.getElementById("root").scrollWidth <= 320'), true);
      for (const mode of ['light', 'dark']) {
        await read('window.sourceControlTest.setTheme(' + JSON.stringify(mode) + ')');
        assert.equal(await read('document.documentElement.classList.contains("dark")'), mode === 'dark');
        await new Promise(resolve => setTimeout(resolve, 300));
        for (const width of [280, 320, 420]) {
          await read('document.getElementById("root").style.width = "' + width + 'px"');
          assert.equal(await read('document.getElementById("root").scrollWidth <= ' + width), true);
        }
        await read('document.getElementById("root").style.width = "320px"');
        await new Promise(resolve => setTimeout(resolve, 100));
        if (process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT) await fs.writeFile(process.env.CAIRNLY_SOURCE_CONTROL_SCREENSHOT + '.' + mode + '.png', (await w.webContents.capturePage()).toPNG());
      }

      await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "Repository actions").click();');
      await wait('!!document.querySelector("[role=menu]")');
      await read('Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.includes("Create branch")).click()');
      await wait('!!document.querySelector("[role=dialog]")');
      assert.equal(await read('Array.from(document.querySelectorAll("input")).some(e => e.getAttribute("aria-label") === "New branch name")'), true);
      await read('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));');
      await wait('!document.querySelector("[role=dialog]")');
      await choose('Repository', 'backend');
      await exists('Stage README.md');
      assert.equal(await read('document.body.textContent.includes("Staged Changes")'), false);
      const graphBeforeIndex = await read('window.sourceControlTest.graphReads.length');
      await click('Stage README.md');
      await exists('Unstage README.md');
      await click('Unstage README.md');
      await exists('Stage README.md');
      await click('Stage README.md');
      await exists('Unstage README.md');
      assert.equal(await read('window.sourceControlTest.graphReads.length'), graphBeforeIndex);
      // Commit, push and open an MR in one runtime call: staged changes only,
      // publishing the branch that has no upstream yet.
      await read('var textarea = Array.from(document.querySelectorAll("input")).find(e => e.getAttribute("aria-label") === "Commit message"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(textarea, "Commit staged fixture"); textarea.dispatchEvent(new Event("input", { bubbles: true }));');
      await wait('!Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "More commit actions").disabled');
      await read('Array.from(document.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === "More commit actions").click()');
      await wait('Array.from(document.querySelectorAll("[role=menuitem]")).some(e => e.textContent.includes("Commit, push & MR") && !e.hasAttribute("data-disabled"))');
      assert.deepEqual(await read('Array.from(document.querySelectorAll("[role=menuitem]")).map(e => e.textContent.trim())'), ['Commit & Push', 'Commit, push & MR', 'Push & Create MR']);
      await read('Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.includes("Commit, push & MR")).click()');
      await wait('window.sourceControlTest.calls.some(c => c.operation === "ship")');
      assert.deepEqual((await read('window.sourceControlTest.calls')).find(c => c.operation === 'ship').body, {
        action: 'commit_push_mr', commitMessage: 'Commit staged fixture', all: false,
        push: { setUpstream: true }, mergeRequest: { draft: true },
      });
      await wait('Array.from(document.querySelectorAll("input")).find(e => e.getAttribute("aria-label") === "Commit message").value === ""');
      await read('var textarea = Array.from(document.querySelectorAll("input")).find(e => e.getAttribute("aria-label") === "Commit message"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(textarea, "Commit staged fixture"); textarea.dispatchEvent(new Event("input", { bubbles: true }));');
      await wait('Array.from(document.querySelectorAll("button")).some(b => b.textContent.trim().startsWith("Commit") && !b.disabled)');
      await read('Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim().startsWith("Commit")).click()');
      await wait('window.sourceControlTest.calls.length === 5 && document.body.textContent.includes("Working tree clean")');
      const calls = await read('window.sourceControlTest.calls');
      assert.deepEqual(calls.map(c => [c.repository, c.operation]), [['backend', 'stage'], ['backend', 'unstage'], ['backend', 'stage'], ['backend', 'ship'], ['backend', 'commit']]);
      assert.deepEqual(calls[4].body, { message: 'Commit staged fixture', all: false });
      await click("Repository discovery settings");
      await wait('!!document.querySelector("[role=dialog]")');
      await read('const depth = document.querySelector("input[type=number]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(depth, "2"); depth.dispatchEvent(new Event("input", { bubbles: true }));');
      await read('Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Apply and scan").click()');
      await wait('window.sourceControlTest.discovery.some(q => new URLSearchParams(q).get("maxDepth") === "2")');
      assert.equal(await read('JSON.parse(localStorage.getItem("git-discovery:fixture")).maxDepth'), 2);
      assert.equal(await read('document.getElementById("root").scrollWidth <= 320'), true);
      await read('window.sourceControlTest.hideBackend()');
      await wait('document.body.textContent.includes("Repository backend is unavailable")');
      assert.equal(await read('!!document.querySelector("[data-commit-controls]")'), false);
      await read('window.sourceControlTest.failGit()');
      await wait('document.body.textContent.includes("Git is not available on this system")');
      assert.equal(await read('!!document.querySelector("[data-git-panel] [role=alert]")'), false);
      console.log(JSON.stringify({ ok: true, calls })); app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(require("electron") as string, [join(root, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout!.on("data", (value) => {
      output += value;
    });
    child.stderr!.on("data", (value) => {
      output += value;
    });
    const timer = setTimeout(() => child?.kill("SIGKILL"), 60_000);
    t.after(() => clearTimeout(timer));
    const [code] = await once(child, "exit");
    assert.equal(code, 0, output);
    assert.match(output, /"ok":true/);
  },
);
