import type {} from "./fixtures/bots-test-globals";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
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
import type { BotMessage } from "../../src/renderer/src/features/bots/api";

const desktop = fileURLToPath(new URL("../../", import.meta.url));

for (const botKind of ["chat_completions", "a2a"] as const) {
test(
  `Bots UI with ${botKind}: stream, navigate, resume, stop, retry and retire ownership`,
  { timeout: 300_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cairnly-bot-completions-ui-"));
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
    const revision = "a".repeat(64);
    const messages: BotMessage[] = [];
    const requests: Array<{ text: string; request_id: string }> = [];
    const listeners = new Set<ServerResponse>();
    let active = "";
    let watches = 0;
    let cancelled = 0;
    const snapshot = () => ({
      request_id: active,
      messages: messages.filter((message) => message.request_id === active),
    });
    const publish = (
      text: string,
      status: BotMessage["status"] = "streaming",
      error_code: string | null = null,
    ) => {
      const message = messages.find(
        (message) => message.request_id === active && !message.is_mine,
      )!;
      Object.assign(message, {
        text,
        status,
        error_code,
        version: (message.version ?? 0) + 1,
      });
      for (const response of listeners) {
        response.write(
          `event: ${status === "streaming" ? "snapshot" : "done"}\ndata: ${JSON.stringify(snapshot())}\n\n`,
        );
        if (status !== "streaming") response.end();
      }
    };
    const stream = (res: ServerResponse) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const done = snapshot().messages[1]?.status !== "streaming";
      res.write(
        `event: ${done ? "done" : "snapshot"}\ndata: ${JSON.stringify(snapshot())}\n\n`,
      );
      if (done) res.end();
      else {
        listeners.add(res);
        res.on("close", () => listeners.delete(res));
      }
    };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://runtime");
      if (url.pathname.startsWith("/api/bots")) {
        res.setHeader("Content-Type", "application/json");
        if (url.searchParams.get("account_id") !== "user-1") {
          res.end(JSON.stringify({ items: [], has_more: false }));
          return;
        }
        if (url.pathname === "/api/bots") {
          res.end(
            JSON.stringify({
              items: [
                {
                  id: "iron",
                  name: "IRON",
                  description: "Release questions",
                  is_agent: false,
                  kind: "chat_completions",
                  revision,
                },
                {
                  id: "helper",
                  name: "Helper",
                  description: "",
                  is_agent: false,
                  kind: botKind,
                  revision,
                },
              ],
              has_more: false,
            }),
          );
          return;
        }
        if (url.pathname === "/api/bots/iron/completions/messages") {
          res.end(
            JSON.stringify({
              items: [],
              has_more: false,
              page_token: null,
              chat_url: null,
            }),
          );
          return;
        }
        if (url.pathname === "/api/bots/helper/completions/messages") {
          res.end(
            JSON.stringify({
              items: messages,
              has_more: false,
              page_token: null,
              chat_url: null,
            }),
          );
          return;
        }
        if (
          url.pathname === "/api/bots/helper/completions" &&
          req.method === "POST"
        ) {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          requests.push(body);
          active = body.request_id;
          const previous = messages.find(
            (message) => message.request_id === active && !message.is_mine,
          );
          if (previous)
            Object.assign(previous, {
              text: "",
              status: "streaming",
              error_code: null,
              version: (previous.version ?? 0) + 1,
            });
          else {
            const shared = {
              request_id: active,
              deleted: false,
            };
            const created = Date.now();
            messages.push(
              {
                ...shared,
                id: `bc_${active}_user`,
                text: body.text,
                kind: "text",
                is_mine: true,
                created_at: created,
                status: "complete",
                version: 0,
              },
              {
                ...shared,
                id: `bc_${active}_assistant`,
                text: "",
                kind: "markdown",
                is_mine: false,
                created_at: created + 1,
                status: "streaming",
                version: 0,
              },
            );
          }
          stream(res);
          return;
        }
        if (url.pathname.endsWith("/cancel")) {
          cancelled++;
          publish("Stopped partial reply", "cancelled", "bots_reply_cancelled");
          res.end(JSON.stringify(snapshot()));
          return;
        }
        if (url.pathname === `/api/bots/helper/completions/${active}`) {
          watches++;
          stream(res);
          return;
        }
        res.statusCode = 404;
        res.end(
          JSON.stringify({
            code: "http_error",
            message: "Wrong bot transport",
            request_id: "fixture",
          }),
        );
        return;
      }
      try {
        const name =
          url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        res.setHeader(
          "Content-Type",
          name.endsWith(".js")
            ? "text/javascript"
            : name.endsWith(".css")
              ? "text/css"
              : "text/html",
        );
        res.end(await readFile(join(root, name)));
      } catch {
        res.statusCode = 404;
        res.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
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
    page.setDefaultNavigationTimeout(120_000);
    await page.goto(`http://127.0.0.1:${port}`);
    try {
      await page
        .getByText(botKind === "a2a" ? "A2A agent" : "Chat completions bot", { exact: true })
        .waitFor({ timeout: 60_000 });
    } catch (error) {
      console.log(
        "[bots-completions] Visible page:",
        await page.locator("body").innerText(),
      );
      throw error;
    }
    await page.getByRole("button", { name: /Helper/ }).click();
    const composer = page.getByRole("textbox", { name: "Message Helper" });
    await composer.waitFor();
    await composer.fill("Hello helper");
    await composer.press("Enter");
    await page.getByText("Hello helper", { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Stop reply", exact: true })
      .waitFor();
    publish("**Streaming reply**\n\n![Architecture diagram](https://images.example/diagram.png)");
    await page.getByText("Streaming reply", { exact: true }).waitFor();
    await page.getByText("Architecture diagram", { exact: true }).waitFor();
    for (const response of [...listeners]) response.end();
    await page
      .getByRole("button", { name: "Reconnect reply", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Stop reply", exact: true })
      .waitFor();
    assert.equal(
      requests.length,
      1,
      "reconnecting does not post the prompt again",
    );
    await composer.fill("Keep my next draft");
    await page.getByRole("button", { name: /IRON/ }).click();
    await page.getByRole("textbox", { name: "Message IRON" }).waitFor();
    await page.getByRole("button", { name: /Helper/ }).click();
    await page
      .getByRole("button", { name: "Stop reply", exact: true })
      .waitFor();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("id") === "bot-message",
      undefined,
      { timeout: 5000 },
    );
    assert.equal(await composer.inputValue(), "Keep my next draft");
    assert.equal(
      requests.length,
      1,
      "reopening watches the existing reply instead of posting again",
    );
    assert.ok(watches > 0);
    publish("**Finished reply**", "complete");
    await page.getByText("Finished reply", { exact: true }).waitFor();
    if (process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR) {
      await page.screenshot({ animations: "disabled", path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, "bots-ready-desktop.png") });
    }
    assert.equal(
      await composer.inputValue(),
      "Keep my next draft",
      "a completed stream preserves the next draft",
    );
    await composer.fill("Stop this reply");
    await composer.press("Enter");
    await page.getByText("Stop this reply", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Stop reply", exact: true }).click();
    await page.getByText("Reply stopped", { exact: true }).waitFor();
    assert.equal(cancelled, 1);
    await page
      .getByRole("button", { name: "Retry reply", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Stop reply", exact: true })
      .waitFor();
    assert.equal(requests[1].request_id, requests[2].request_id);
    assert.equal(
      messages.filter((message) => message.is_mine).length,
      2,
      "retry does not create another user message",
    );
    publish("Recovered reply", "complete");
    await page.getByText("Recovered reply", { exact: true }).waitFor();
    await composer.fill("Credentials failure");
    await composer.press("Enter");
    await page.getByText("Credentials failure", { exact: true }).waitFor();
    publish("", "error", "bots_endpoint_auth");
    await page
      .getByText(
        "This bot could not authenticate. Ask your administrator to check its credentials.",
        { exact: true },
      )
      .waitFor();
    const audit = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      audit.violations.map((item) => ({
        id: item.id,
        nodes: item.nodes.map((node) => node.target),
      })),
      [],
    );
    await page.setViewportSize({ width: 480, height: 720 });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page.evaluate(() => window.botsTest.setAccount("user-2"));
    await page.getByRole("heading", { name: "No bots available" }).waitFor();
    assert.equal(
      await page.getByText("Recovered reply", { exact: true }).count(),
      0,
    );
  },
);

}
