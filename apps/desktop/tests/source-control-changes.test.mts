import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { readFileSync } from "node:fs";
const i18n = createInstance();
await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  interpolation: { escapeValue: false },
  resources: {
    en: {
      chat: JSON.parse(
        readFileSync(
          new URL("../../../packages/localization/renderer/en/chat.json", import.meta.url),
          "utf8",
        ),
      ),
    },
    "zh-CN": {
      chat: JSON.parse(
        readFileSync(
          new URL(
            "../../../packages/localization/renderer/zh-CN/chat.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    },
  },
});
import { renderToStaticMarkup } from "react-dom/server";
import { SourceControlChanges } from "../src/renderer/src/features/git/components/SourceControlChanges.tsx";

test("partially staged files appear in both independently open sections; conflicts stay separate", () => {
  const html = renderToStaticMarkup(
    React.createElement(SourceControlChanges, {
      files: [
        { path: "both.txt", status: "M", staged: true, unstaged: true },
        {
          path: "conflict.txt",
          status: "U",
          conflicted: true,
          staged: true,
          unstaged: true,
        },
      ],
      busy: false,
      onOpen: () => {},
      onStage: () => {},
      onUnstage: () => {},
      onDiscard: () => {},
    }),
  );
  assert.equal((html.match(/Open staged diff for both.txt/g) ?? []).length, 1);
  assert.equal(
    (html.match(/Open unstaged diff for both.txt/g) ?? []).length,
    1,
  );
  assert.equal(
    (html.match(/Open unstaged diff for conflict.txt/g) ?? []).length,
    1,
  );
  assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 3);
  assert.ok(html.includes("Merge Changes"));
});

test("change sections and accessible file actions use the selected language", async () => {
  await i18n.changeLanguage("zh-CN");
  try {
    const html = renderToStaticMarkup(
      React.createElement(SourceControlChanges, {
        files: [
          { path: "file.txt", status: "M", staged: true, unstaged: true },
        ],
        busy: false,
        onOpen() {},
        onStage() {},
        onUnstage() {},
        onDiscard() {},
      }),
    );
    assert.ok(html.includes("已暂存"));
    assert.ok(html.includes("取消暂存 file.txt"));
    assert.ok(html.includes("以树形查看变更"));
    assert.ok(!html.includes("Staged Changes"));
    assert.ok(!html.includes("Discard unstaged"));
  } finally {
    await i18n.changeLanguage("en");
  }
});
