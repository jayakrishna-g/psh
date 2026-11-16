// T3 Code's openVsxThemes.test.ts, on node:test. Requests are answered by
// setOpenVsxFetchForTests where T3 stubs the global fetch.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import JSZip from "jszip";

import {
  importOpenVsxThemeExtension,
  searchOpenVsxThemes,
  setOpenVsxFetchForTests,
  type OpenVsxThemeExtension,
} from "../src/renderer/src/lib/theme/open-vsx-themes.ts";
import { getThemeColorsForMode, themeColorToHex } from "../src/renderer/src/lib/theme/palette.ts";

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

type FetchImpl = (input: string | URL) => Promise<Response>;
/** A fetch fake that records the calls it received, as T3's mocks do. */
function mockFn(impl: FetchImpl) {
  const calls: Array<[string | URL]> = [];
  return Object.assign(
    (input: string | URL) => {
      calls.push([input]);
      return impl(input);
    },
    { mock: { calls } },
  );
}

const ASSET_ROOT = "https://open-vsx.org/api/demo/theme/1.0.0/file";

function extensionDetail(overrides: Record<string, unknown> = {}) {
  return {
    namespace: "demo",
    name: "theme",
    displayName: "Demo Theme",
    description: "A nice theme",
    version: "1.0.0",
    downloadCount: 123456,
    license: "MIT",
    repository: "https://github.com/demo/theme",
    files: {
      icon: `${ASSET_ROOT}/icon.png`,
      manifest: `${ASSET_ROOT}/package.json`,
      sha256: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
      download: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
    },
    ...overrides,
  };
}

afterEach(() => {
  setOpenVsxFetchForTests();
});

describe("Open VSX themes", () => {
  it("searches theme extensions and keeps only supported open-source licenses", async () => {
    const fetchMock = mockFn(async (input) => {
      const url = String(input);
      if (url.includes("/-/search?")) {
        return new Response(
          JSON.stringify({
            extensions: [
              { namespace: "demo", name: "theme" },
              { namespace: "icons", name: "theme" },
              { namespace: "oversized", name: "theme" },
              { namespace: "unlicensed", name: "theme" },
              { namespace: "unavailable", name: "theme" },
              { namespace: "closed", name: "theme" },
              { namespace: "huge", name: "theme" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/icons/theme")) {
        return new Response(
          JSON.stringify(
            extensionDetail({
              namespace: "icons",
              files: {
                ...extensionDetail().files,
                manifest: `${ASSET_ROOT.replace("demo/theme", "icons/theme")}/package.json`,
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith("/oversized/theme")) {
        return new Response(
          JSON.stringify(
            extensionDetail({
              namespace: "oversized",
              files: {
                ...extensionDetail().files,
                download: `${ASSET_ROOT.replace("demo/theme", "oversized/theme")}/oversized.vsix`,
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith("/unlicensed/theme")) {
        return new Response(
          JSON.stringify(
            extensionDetail({
              namespace: "unlicensed",
              files: {
                ...extensionDetail().files,
                manifest: `${ASSET_ROOT.replace("demo/theme", "unlicensed/theme")}/package.json`,
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith("/unavailable/theme")) {
        return new Response(
          JSON.stringify(
            extensionDetail({
              namespace: "unavailable",
              files: {
                ...extensionDetail().files,
                download: `${ASSET_ROOT.replace("demo/theme", "unavailable/theme")}/unavailable.vsix`,
                manifest: `${ASSET_ROOT.replace("demo/theme", "unavailable/theme")}/package.json`,
              },
            }),
          ),
          { status: 200 },
        );
      }
      if (url.endsWith("/closed/theme")) {
        return new Response(
          JSON.stringify(extensionDetail({ namespace: "closed", license: "All Rights Reserved" })),
          { status: 200 },
        );
      }
      if (url.endsWith("/huge/theme")) {
        return new Response(JSON.stringify({ padding: "x".repeat(256 * 1024) }), { status: 200 });
      }
      if (url.endsWith("/oversized/theme/1.0.0/file/oversized.vsix")) {
        return new Response(null, {
          headers: { "content-length": String(20 * 1024 * 1024 + 1) },
          status: 200,
        });
      }
      if (url.endsWith("/unavailable/theme/1.0.0/file/unavailable.vsix")) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith(".vsix")) {
        return new Response(null, { headers: { "content-length": "1024" }, status: 200 });
      }
      if (url.endsWith("/icons/theme/1.0.0/file/package.json")) {
        return new Response(JSON.stringify({ contributes: { iconThemes: [{}] } }), { status: 200 });
      }
      if (url.endsWith("/unlicensed/theme/1.0.0/file/package.json")) {
        return new Response(
          JSON.stringify({ contributes: { themes: [{ path: "./theme.json" }] } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/unavailable/theme/1.0.0/file/package.json")) {
        return new Response(
          JSON.stringify({ license: "MIT", contributes: { themes: [{ path: "./theme.json" }] } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/demo/theme/1.0.0/file/package.json")) {
        return new Response(
          JSON.stringify({ license: "MIT", contributes: { themes: [{ path: "./theme.json" }] } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(extensionDetail()), { status: 200 });
    });
    setOpenVsxFetchForTests(fetchMock);

    const results = await searchOpenVsxThemes("  dracula  ");

    assert.equal(results.length, 1);
    assert.partialDeepStrictEqual(results[0], {
      id: "demo.theme",
      name: "Demo Theme",
      publisher: "demo",
      downloadCount: 123456,
      iconUrl: `${ASSET_ROOT}/icon.png`,
      sourceUrl: "https://github.com/demo/theme",
      license: "MIT",
    });
    const searchUrl = new URL(String(fetchMock.mock.calls[0]![0]));
    assert.equal(searchUrl.searchParams.get("query"), "dracula");
    assert.equal(searchUrl.searchParams.get("category"), "Themes");
    assert.equal(searchUrl.searchParams.get("sortBy"), "downloadCount");
    assert.equal(searchUrl.searchParams.get("sortOrder"), "desc");
    assert.equal(searchUrl.searchParams.get("size"), "16");
  });

  it("reports an unavailable search when every detail request fails", async () => {
    setOpenVsxFetchForTests(
      mockFn(async (input) => {
        if (String(input).includes("/-/search?")) {
          return new Response(
            JSON.stringify({ extensions: [{ namespace: "demo", name: "theme" }] }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 429 });
      }),
    );

    await assert.rejects(searchOpenVsxThemes("dracula"), (error: Error) => { assert.ok(error.message.includes("Open VSX theme details are unavailable"), error.message); return true; });
  });

  it("downloads a verified VSIX, reads JSONC includes, and pairs contributed variants", async () => {
    const zip = new JSZip();
    zip.file("extension/.gitkeep", "");
    for (let index = 0; index < 3_000; index += 1) {
      zip.file(`extension/node_modules/package-${index}.js`, "");
    }
    zip.file(
      "extension/themes/base.jsonc",
      `{
        // inherited workbench colors
        "colors": {
          "editor.foreground": "#eeeeee",
          "focusBorder": "#8b5cf6",
          "editor.findMatchBackground": "#663399",
          "editor.findMatchForeground": "#ffffff",
          "editor.findMatchHighlightBackground": "#445566",
          "editor.findMatchHighlightForeground": "#ffffff",
        },
      }`,
    );
    zip.file(
      "extension/themes/demo-dark.json",
      `{
        "include": "./base.jsonc",
        "colors": {
          "editor.background": "#111111",
          "editor.findMatchHighlightBackground": "#ffffff20"
        }
      }`,
    );
    zip.file(
      "extension/themes/demo-light.json",
      `{
        "colors": {
          "editor.background": "#fafafa",
          "editor.foreground": "#222222",
          "focusBorder": "#8b5cf6",
          "editor.findMatchBackground": "#335577",
          "editor.findMatchForeground": "#ffffff",
          "editor.findMatchHighlightBackground": "#bbddff",
          "editor.findMatchHighlightForeground": "#112233"
        }
      }`,
    );
    zip.file(
      "extension/themes/demo.json",
      `{
        "colors": {
          "editor.background": "#181818",
          "editor.foreground": "#eeeeee"
        }
      }`,
    );
    const packagedManifest = {
      publisher: "demo",
      name: "theme",
      version: "1.0.0",
      license: "MIT",
      contributes: {
        themes: [
          { label: "Demo Dark", uiTheme: "vs-dark", path: "./themes/demo-dark.json" },
          { label: "Demo Light", uiTheme: "vs", path: "./themes/demo-light.json" },
          { label: "Demo", uiTheme: "vs-dark", path: "./themes/demo.json" },
        ],
      },
    };
    let packageBytes = new ArrayBuffer(0);
    let checksum = "";
    const rebuildPackage = async () => {
      zip.file("extension/package.json", JSON.stringify(packagedManifest));
      packageBytes = await zip.generateAsync({
        type: "arraybuffer",
        comment: `PK\u0005\u0006${"x".repeat(26)}`,
      });
      checksum = [...sha256(new Uint8Array(packageBytes))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    };
    await rebuildPackage();
    const manifest = {
      contributes: { themes: [{ label: "Wrong", path: "./themes/missing.json" }] },
    };
    const extension: OpenVsxThemeExtension = {
      collectionId: "open-vsx:demo.theme",
      id: "demo.theme",
      name: "Demo Theme",
      publisher: "demo",
      description: "",
      downloadCount: 1,
      iconUrl: null,
      sourceUrl: null,
      license: "MIT",
      manifestUrl: `${ASSET_ROOT}/package.json`,
      sha256Url: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
      version: "1.0.0",
      vsixUrl: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
    };
    setOpenVsxFetchForTests(
      mockFn(async (input) => {
        const url = String(input);
        if (url === extension.manifestUrl) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (url === extension.sha256Url) return new Response(`${checksum}  demo.vsix`);
        return new Response(packageBytes, {
          status: 200,
          headers: { "Content-Length": String(packageBytes.byteLength) },
        });
      }),
    );

    const themes = await importOpenVsxThemeExtension(extension);

    assert.equal((themes).length, 2);
    assert.equal(new Set(themes.map((theme) => theme.id)).size, 2);
    assert.equal(themes.every((theme) => /^ovx-[a-z0-9-]+-[0-9a-f]{12}$/.test(theme.id)), true);
    assert.equal(themes.every((theme) => theme.collection?.id === "open-vsx:demo.theme"), true);
    const paired = themes.find(
      (theme) =>
        getThemeColorsForMode(theme, "light") !== null &&
        getThemeColorsForMode(theme, "dark") !== null,
    )!;
    assert.equal(paired.label, "Demo");
    assert.equal(themeColorToHex(paired.colors.canvas), "#fafafa");
    assert.equal(themeColorToHex(getThemeColorsForMode(paired, "dark")!.canvas), "#111111");
    assert.equal(themeColorToHex(getThemeColorsForMode(paired, "dark")!.text), "#eeeeee");
    const darkColors = getThemeColorsForMode(paired, "dark")!;
    assert.equal(themeColorToHex(darkColors.searchMatchActiveBackground), "#663399");
    assert.equal(themeColorToHex(darkColors.searchMatchActiveForeground), "#ffffff");
    assert.equal(themeColorToHex(darkColors.searchMatchBackground), "#2f2f2f");
    assert.equal(themeColorToHex(darkColors.searchMatchForeground), "#ffffff");
    assert.equal(themeColorToHex(paired.colors.searchMatchActiveBackground), "#335577");
    assert.equal(themeColorToHex(paired.colors.searchMatchActiveForeground), "#ffffff");
    assert.equal(themeColorToHex(paired.colors.searchMatchBackground), "#bbddff");
    assert.equal(themeColorToHex(paired.colors.searchMatchForeground), "#112233");

    packagedManifest.contributes.themes[0]!.label = "Renamed Dark";
    packagedManifest.contributes.themes[1]!.label = "Renamed Light";
    packagedManifest.contributes.themes[2]!.label = "Renamed Solo";
    await rebuildPackage();
    const renamedThemes = await importOpenVsxThemeExtension(extension);
    assert.deepEqual(renamedThemes.map((theme) => theme.id), themes.map((theme) => theme.id));

    packagedManifest.contributes.themes.push({
      label: "Duplicate Demo",
      uiTheme: "vs-dark",
      path: "./themes/demo.json",
    });
    await rebuildPackage();
    const duplicatePathThemes = await importOpenVsxThemeExtension(extension);
    assert.equal(new Set(duplicatePathThemes.map((theme) => theme.id)).size, duplicatePathThemes.length);
    assert.equal(themes.every(({ id }) => duplicatePathThemes.some((theme) => theme.id === id)), true);
    packagedManifest.contributes.themes.pop();

    packagedManifest.contributes.themes[2]!.path = "./themes/missing.json";
    await rebuildPackage();
    await assert.rejects(importOpenVsxThemeExtension(extension), (error: Error) => { assert.ok(error.message.includes("could not be imported safely"), error.message); return true; });
    packagedManifest.contributes.themes[2]!.path = "./themes/demo.json";

    packagedManifest.license = "Proprietary";
    await rebuildPackage();
    await assert.rejects(importOpenVsxThemeExtension(extension), (error: Error) => { assert.ok(error.message.includes("does not match its advertised license"), error.message); return true; });

    Reflect.deleteProperty(packagedManifest, "license");
    await rebuildPackage();
    await assert.rejects(importOpenVsxThemeExtension(extension), (error: Error) => { assert.ok(error.message.includes("does not match its advertised license"), error.message); return true; });
  });

  it("stops import work when the request is cancelled", async () => {
    const packageBytes = new Uint8Array([1, 2, 3]);
    const checksum = [...sha256(packageBytes)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const controller = new AbortController();
    const extension: OpenVsxThemeExtension = {
      collectionId: "open-vsx:demo.theme",
      id: "demo.theme",
      name: "Demo Theme",
      publisher: "demo",
      description: "",
      downloadCount: 1,
      iconUrl: null,
      sourceUrl: null,
      license: "MIT",
      manifestUrl: `${ASSET_ROOT}/package.json`,
      sha256Url: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
      version: "1.0.0",
      vsixUrl: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
    };
    setOpenVsxFetchForTests(
      mockFn(async (input) => {
        const url = String(input);
        if (url === extension.manifestUrl) {
          return new Response(
            JSON.stringify({ contributes: { themes: [{ path: "./theme.json" }] } }),
          );
        }
        if (url === extension.sha256Url) {
          controller.abort();
          return new Response(checksum);
        }
        return new Response(packageBytes);
      }),
    );

    await assert.rejects(importOpenVsxThemeExtension(extension, controller.signal), {
      name: "AbortError",
    });
  });

  it("rejects a package whose Open VSX checksum does not match", async () => {
    const extension: OpenVsxThemeExtension = {
      collectionId: "open-vsx:demo.theme",
      id: "demo.theme",
      name: "Demo Theme",
      publisher: "demo",
      description: "",
      downloadCount: 1,
      iconUrl: null,
      sourceUrl: null,
      license: "MIT",
      manifestUrl: `${ASSET_ROOT}/package.json`,
      sha256Url: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
      version: "1.0.0",
      vsixUrl: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
    };
    setOpenVsxFetchForTests(
      mockFn(async (input) => {
        const url = String(input);
        if (url === extension.manifestUrl) {
          return new Response(
            JSON.stringify({ contributes: { themes: [{ path: "./theme.json" }] } }),
          );
        }
        if (url === extension.sha256Url) return new Response("0".repeat(64));
        return new Response(new Uint8Array([1, 2, 3]));
      }),
    );

    await assert.rejects(importOpenVsxThemeExtension(extension), (error: Error) => { assert.ok(error.message.includes("integrity check"), error.message); return true; });
  });
});
