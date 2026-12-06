import type {} from "./fixtures/bots-test-globals";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { CompanyBot } from "../../src/renderer/src/features/bots/api";

const desktop = fileURLToPath(new URL("../../", import.meta.url));

test(
  "Personal bots: add, retry validation, reload, remove, and retire the dialog on account change",
  { timeout: 300_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cairnly-personal-bots-ui-"));
    await build({
      configFile: false,
      root: desktop,
      resolve: {
        alias: {
          "@": join(desktop, "src/renderer/src"),
          "@shared": join(desktop, "src/shared"),
        },
      },
      define: { "process.env.NODE_ENV": '"test"' },
      plugins: [tailwindcss(), react()],
      logLevel: "warn",
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        target: "esnext",
        lib: {
          entry: join(desktop, "tests/e2e/fixtures/bots-renderer.tsx"),
          formats: ["es"],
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
      '<html lang="en"><head><title>Bots</title><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>',
    );

    const bots: CompanyBot[] = [
      {
        id: "iron",
        name: "IRON",
        description: "Investigates infrastructure incidents and job failures.",
        kind: "chat_completions",
        is_agent: true,
        source: "company",
        revision: "b".repeat(64),
      },
    ];
    let reject = true;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://runtime");
      if (url.pathname.startsWith("/api/bots")) {
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && url.pathname === "/api/bots/personal") {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          assert.equal(
            body.agent_card_url,
            "https://agent.example/.well-known/agent-card.json",
          );
          assert.equal(body.name, "Demo agent");
          assert.equal(body.description, "Answers demo questions");
          assert.equal(url.searchParams.get("account_id"), "user-1");
          if (reject) {
            reject = false;
            res.writeHead(502);
            res.end(
              JSON.stringify({
                error: {
                  code: "bots_a2a_unsupported",
                  message: "Unsupported A2A agent",
                  request_id: "test",
                },
              }),
            );
            return;
          }
          const bot = {
            id: "personal-one",
            name: "Demo agent",
            description: "Answers demo questions",
            kind: "a2a" as const,
            is_agent: true,
            source: "personal" as const,
            revision: "a".repeat(64),
          };
          bots.push(bot);
          res.writeHead(201);
          res.end(JSON.stringify(bot));
          return;
        }
        if (req.method === "DELETE") {
          const removedId = url.pathname.split("/").at(-1);
          assert.equal(removedId, "personal-one");
          bots.splice(
            bots.findIndex((bot) => bot.id === removedId),
            1,
          );
          res.writeHead(204);
          res.end();
          return;
        }
        res.end(
          JSON.stringify(
            url.pathname === "/api/bots"
              ? { items: bots, has_more: false }
              : {
                  items: [],
                  has_more: false,
                  page_token: null,
                  chat_url: null,
                },
          ),
        );
        return;
      }
      try {
        const path =
          url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        res.setHeader(
          "Content-Type",
          path.endsWith(".js")
            ? "application/javascript"
            : path.endsWith(".css")
              ? "text/css"
              : "text/html",
        );
        res.end(await readFile(join(root, path)));
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const browser = await chromium.launch({ headless: true });
    t.after(async () => {
      await browser.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(
      `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    );
    await page
      .getByRole("list", { name: "Company bots" })
      .getByRole("button", { name: /IRON/ })
      .waitFor();
    const directory = page.getByRole("complementary", { name: "Directory" });
    assert.ok(
      Math.abs((await directory.boundingBox())!.y) < 2,
      "the directory starts at the top without an empty Bots title row",
    );
    await directory
      .getByRole("heading", { name: "Bots", exact: true })
      .waitFor();
    await page.evaluate(() => window.botsTest.setSidebarOpen(false));
    const reopenSidebar = page.getByRole("button", {
      name: "Toggle sidebar",
      exact: true,
    });
    await reopenSidebar.waitFor();
    const directoryBox = (await directory.boundingBox())!;
    const refreshBox = (await directory
      .getByRole("button", { name: "Refresh bot directory" })
      .boundingBox())!;
    assert.ok(
      refreshBox.x + refreshBox.width <= directoryBox.x + directoryBox.width,
      "directory controls fit beside the macOS traffic-light spacer",
    );
    await reopenSidebar.click();
    await reopenSidebar.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Add bot", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /Add (A2A )?bot/ });
    assert.equal(
      await dialog
        .getByRole("textbox", { name: "Name (optional)", exact: true })
        .isVisible(),
      false,
    );
    await dialog
      .getByRole("textbox", { name: "Agent Card URL" })
      .fill("https://agent.example/.well-known/agent-card.json");
    assert.equal(
      (await new AxeBuilder({ page }).include('[role="dialog"]').analyze())
        .violations.length,
      0,
    );
    if (process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR) {
      await page.screenshot({
        animations: "disabled",
        path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, "add-bot-dark.png"),
      });
      await page.evaluate(() => window.botsTest.setDark(false));
      await page.screenshot({
        animations: "disabled",
        path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, "add-bot-light.png"),
      });
      await page.evaluate(() => window.botsTest.setDark(true));
    }
    const customize = dialog.getByRole("button", {
      name: "Customize name and description",
    });
    await customize.click();
    await dialog
      .getByRole("textbox", { name: "Name (optional)", exact: true })
      .fill("Demo agent");
    await dialog
      .getByRole("textbox", { name: "Description (optional)", exact: true })
      .fill("Answers demo questions");
    await customize.click();
    assert.equal(await customize.getAttribute("aria-expanded"), "false");
    await customize.click();
    assert.equal(
      await dialog
        .getByRole("textbox", { name: "Name (optional)", exact: true })
        .inputValue(),
      "Demo agent",
    );
    await page.setViewportSize({ width: 480, height: 640 });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await dialog
      .getByRole("button", { name: "Add bot", exact: true })
      .scrollIntoViewIfNeeded();
    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.getByRole("button", { name: "Add bot", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(
      await dialog
        .getByRole("textbox", { name: "Agent Card URL" })
        .inputValue(),
      "https://agent.example/.well-known/agent-card.json",
    );
    await dialog.getByRole("button", { name: "Add bot", exact: true }).click();
    await page.getByRole("textbox", { name: "Message Demo agent" }).waitFor();
    const conversationHeader = page.locator("header").filter({
      has: page.getByRole("heading", { name: "Demo agent", exact: true }),
    });
    assert.ok(
      Math.abs(
        (await conversationHeader.boundingBox())!.y -
          (await directory.boundingBox())!.y,
      ) < 2,
      "the bot identity and directory share one header row",
    );
    await page.reload();
    await page.getByRole("textbox", { name: "Message Demo agent" }).waitFor();
    await page
      .getByRole("list", { name: "Your bots" })
      .getByRole("button", { name: /Demo agent/ })
      .waitFor();
    await page
      .getByRole("list", { name: "Company bots" })
      .getByRole("button", { name: /IRON/ })
      .waitFor();
    const search = page.getByRole("textbox", {
      name: "Search bots",
      exact: true,
    });
    await search.fill("infrastructure");
    await page
      .getByRole("list", { name: "Your bots" })
      .waitFor({ state: "hidden" });
    await page.getByRole("textbox", { name: "Message Demo agent" }).waitFor();
    await page.getByRole("button", { name: "Clear search" }).click();
    await page.getByRole("list", { name: "Your bots" }).waitFor();
    await page.setViewportSize({ width: 480, height: 640 });
    await page.evaluate(() => window.botsTest.setSidebarOpen(false));
    await reopenSidebar.waitFor();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page.getByRole("button", { name: "Show bots", exact: true }).click();
    await search.waitFor();
    await directory.getByRole("button", { name: /Demo agent/ }).click();
    await page.getByRole("textbox", { name: "Message Demo agent" }).waitFor();
    await page.evaluate(() => window.botsTest.setSidebarOpen(true));
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations, []);
    if (process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR) {
      await page.screenshot({
        animations: "disabled",
        path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, "directory-dark.png"),
      });
      await page.evaluate(() => window.botsTest.setDark(false));
      assert.deepEqual(
        (await new AxeBuilder({ page }).analyze()).violations,
        [],
      );
      await page.screenshot({
        animations: "disabled",
        path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, "directory-light.png"),
      });
      await page.evaluate(() => window.botsTest.setDark(true));
    }
    // Custom window chrome owns the identity and actions without a second header.
    await page.goto(`${page.url()}#custom-titlebar`);
    await page.reload();
    const titlebar = page.getByRole("banner", { name: "App title bar" });
    await titlebar
      .getByRole("heading", { name: "Demo agent", exact: true })
      .waitFor();
    assert.equal(await page.locator("header").count(), 1);
    assert.equal(
      await page.getByRole("button", { name: "Refresh conversation" }).count(),
      1,
    );
    await titlebar
      .getByRole("button", { name: "Refresh conversation" })
      .click();
    await page.setViewportSize({ width: 480, height: 640 });
    await titlebar
      .getByRole("button", { name: "Show bots", exact: true })
      .click();
    await titlebar.getByText("Bots", { exact: true }).waitFor();
    assert.equal(
      await titlebar
        .getByRole("button", { name: "Refresh conversation" })
        .count(),
      0,
    );
    await directory.getByRole("button", { name: /Demo agent/ }).click();
    await titlebar
      .getByRole("heading", { name: "Demo agent", exact: true })
      .waitFor();
    await titlebar.getByRole("button", { name: "Remove Demo agent" }).click();
    await page
      .getByRole("dialog", { name: "Remove bot?" })
      .getByRole("button", { name: "Remove bot", exact: true })
      .click();
    await page
      .getByRole("list", { name: "Your bots" })
      .waitFor({ state: "hidden" });
    assert.equal(bots.length, 1);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Add bot", exact: true }).click();
    await dialog.waitFor();
    await page.evaluate(() => window.botsTest.setConnected(false));
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => window.botsTest.setConnected(true));
    await page.getByRole("list", { name: "Company bots" }).waitFor();
    assert.equal(
      await dialog.count(),
      0,
      "reconnecting must not reopen a retired dialog",
    );
    await page.getByRole("button", { name: "Add bot", exact: true }).click();
    await dialog.waitFor();
    await page.evaluate(() => window.botsTest.setAccount("user-2"));
    await dialog.waitFor({ state: "hidden" });
  },
);
