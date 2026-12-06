// T3 Code's vscodeThemeImport.test.ts, on node:test.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  getThemeColorsForMode,
  themeColorToHex,
  THEME_FILE_VERSION,
  toCanonicalThemeColor,
} from "../src/renderer/src/lib/theme/palette.ts";
import {
  isVsCodeThemeFile,
  pairVsCodeThemes,
  parseThemeJson,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
} from "../src/renderer/src/lib/theme/vscode-theme-import.ts";

/** Vitest's it.each, for the tables these cases were written with. */
function itEach<Row>(rows: ReadonlyArray<Row>) {
  return (name: string, fn: (...args: Row extends ReadonlyArray<unknown> ? Row : [Row]) => void) => {
    for (const row of rows) {
      const args = (Array.isArray(row) ? row : [row]) as Row extends ReadonlyArray<unknown> ? Row : [Row];
      it(name.replace("%s", String(args[0])), () => fn(...args));
    }
  };
}

function asHex(value: string): string {
  const hex = themeColorToHex(value);
  if (!hex) throw new Error(`Expected a theme color, received ${value}`);
  return hex;
}

function contrastRatio(first: string, second: string): number {
  const toChannels = (value: string) => {
    const hex = asHex(value).slice(1);
    return [0, 1, 2].map(
      (channel) => Number.parseInt(hex.slice(channel * 2, channel * 2 + 2), 16) / 255,
    );
  };
  const luminance = (value: string) =>
    toChannels(value)
      .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

function oklchParts(value: string): { chroma: number; hue: number } {
  const [, chroma, hue] = /^oklch\(\S+ (\S+) (\S+)\)$/.exec(value)!;
  return { chroma: Number(chroma), hue: Number(hue) };
}

const VSCODE_DARK = {
  name: "pierre-dark-soft",
  type: "dark",
  colors: {
    "editor.background": "#171717",
    "editor.foreground": "#d4d4d4",
    foreground: "#d4d4d4",
    "sideBar.background": "#101010",
    "sideBar.foreground": "#8a8a8a",
    "sideBar.border": "#1d1d1d",
    focusBorder: "#69b1ff",
    "button.background": "#69b1ff",
    "button.foreground": "#171717",
    "input.border": "#2c2c2c",
    "input.placeholderForeground": "#525252",
    "terminal.background": "#101010",
    "terminal.foreground": "#8a8a8a",
    "list.hoverBackground": "#1f3e5e59",
    "list.activeSelectionBackground": "#1f3e5e99",
  },
  tokenColors: [],
};

describe("VS Code theme import", () => {
  it("recognises workbench themes and rejects our own files", () => {
    assert.equal(isVsCodeThemeFile(VSCODE_DARK), true);
    assert.equal(isVsCodeThemeFile({ type: "dark", tokenColors: [] }), true);
    assert.equal(
      isVsCodeThemeFile({
        version: THEME_FILE_VERSION,
        name: "Aurora",
        appearance: "light",
        colors: { canvas: "#ffffff" },
      }), false);
    assert.equal(isVsCodeThemeFile("nope"), false);
  });

  it("carries the editor surfaces and accent across", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    assert.equal(theme.label, "Pierre Dark Soft");
    assert.equal(theme.appearance, "dark");
    assert.equal(asHex(theme.colors.canvas), "#171717");
    assert.equal(asHex(theme.colors.text), "#d4d4d4");
    assert.equal(asHex(theme.colors.accent), "#69b1ff");
    assert.equal(asHex(theme.colors.sidebar), "#101010");
    assert.equal(asHex(theme.colors.terminalBackground), "#101010");
  });

  it("keeps a fallback placeholder dimmer than entered text", () => {
    const theme = parseVsCodeThemeFile({
      name: "Dark placeholder fallback",
      type: "dark",
      colors: {
        "editor.background": "#1e1e2e",
        "editor.foreground": "#cdd6f4",
        "input.placeholderForeground": "#cdd6f473",
      },
    });

    assert.ok((
      contrastRatio(theme.colors.placeholder, theme.colors.surfaceRaised)) >= (4.5));
    assert.ok((contrastRatio(theme.colors.placeholder, theme.colors.canvas)) >= (4.5));
    assert.ok((contrastRatio(theme.colors.placeholder, theme.colors.canvas)) < (contrastRatio(theme.colors.text, theme.colors.canvas)));
  });

  it("moves reserved VS Code names to a non-reserved id", () => {
    const darkPlus = parseVsCodeThemeFile({
      name: "Dark+",
      type: "dark",
      colors: { "editor.background": "#1e1e1e" },
    });
    assert.equal(darkPlus.label, "Dark+");
    assert.notEqual(darkPlus.id, "dark");
    assert.equal(darkPlus.id, "dark-vscode");
  });

  it("keeps Dark+ and Light+ as separate themes instead of pairing them as +", () => {
    const themes = pairVsCodeThemes([
      parseVsCodeThemeFile({
        name: "Light+",
        type: "light",
        colors: { "editor.background": "#ffffff" },
      }),
      parseVsCodeThemeFile({
        name: "Dark+",
        type: "dark",
        colors: { "editor.background": "#1e1e1e" },
      }),
    ]);
    assert.deepEqual(themes.map((theme) => [theme.id, theme.label]), [
      ["light-vscode", "Light+"],
      ["dark-vscode", "Dark+"],
    ]);
  });

  it("prefers a visible input background over a transparent border", () => {
    const catppuccin = parseVsCodeThemeFile({
      name: "Catppuccin Mocha",
      type: "dark",
      colors: {
        "editor.background": "#1e1e2e",
        "input.border": "#00000000",
        "input.background": "#313244",
      },
    });
    assert.equal(asHex(catppuccin.colors.input), "#313244");
  });

  it("keeps unchecked inputs distinct from the checked action color", () => {
    const gruvbox = parseVsCodeThemeFile({
      name: "Gruvbox Light Soft",
      type: "light",
      colors: {
        "editor.background": "#f2e5bc",
        "button.background": "#45858880",
        "input.background": "#45858880",
        "input.border": "#928374",
      },
    });
    assert.ok((
      contrastRatio(gruvbox.colors.input, gruvbox.colors.messageAction)) >= (1.1));
  });

  it("skips a transparent focus border for a visible accent key", () => {
    const vitesse = parseVsCodeThemeFile({
      name: "Vitesse Dark",
      type: "dark",
      colors: {
        "editor.background": "#121212",
        focusBorder: "#00000000",
        "button.background": "#4d9375",
      },
    });
    assert.equal(asHex(vitesse.colors.accent), "#4d9375");
    assert.equal(asHex(vitesse.colors.focus), "#4d9375");
    assert.ok((contrastRatio(vitesse.colors.focus, vitesse.colors.canvas)) >= (1.1));
  });

  it("keeps focus visible against an explicit raised surface", () => {
    const theme = parseVsCodeThemeFile({
      name: "Raised focus",
      type: "dark",
      colors: {
        "editor.background": "#000000",
        focusBorder: "#111111",
        "editorWidget.background": "#111111",
        "button.background": "#4d9375",
      },
    });
    assert.ok((contrastRatio(theme.colors.focus, theme.colors.surfaceRaised)) >= (1.1));
    assert.equal(asHex(theme.colors.focus), "#4d9375");
  });

  it("skips a transparent button background for the action color", () => {
    const theme = parseVsCodeThemeFile({
      name: "Transparent button",
      type: "dark",
      colors: {
        "editor.background": "#121212",
        focusBorder: "#4d9375",
        "button.background": "#00000000",
      },
    });
    assert.equal(asHex(theme.colors.messageAction), "#4d9375");
  });
  it("composites find backgrounds onto the canvas and foregrounds onto their match", () => {
    const { colors } = parseVsCodeThemeFile({
      type: "dark",
      colors: {
        "editor.background": "#202020",
        "editor.findMatchBackground": "#33669980",
        "editor.findMatchForeground": "#ffffffcc",
        "editor.findMatchHighlightBackground": "#ffcc0040",
        "editor.findMatchHighlightForeground": "#ffffff",
      },
    });

    assert.equal(asHex(colors.searchMatchActiveBackground), "#2a435d");
    assert.equal(asHex(colors.searchMatchActiveForeground), "#d4d9df");
    assert.equal(asHex(colors.searchMatchBackground), "#584b18");
    assert.equal(asHex(colors.searchMatchForeground), "#ffffff");
  });

  itEach(["light", "dark"])(
    "keeps missing or invalid find colours readable in %s themes",
    (type) => {
      const base = {
        "editor.background": type === "dark" ? "#101010" : "#fafafa",
      };
      const missing = parseVsCodeThemeFile({ type, colors: base }).colors;
      const invalid = parseVsCodeThemeFile({
        type,
        colors: {
          ...base,
          "editor.findMatchBackground": "not-a-colour",
          "editor.findMatchForeground": 42,
          "editor.findMatchHighlightBackground": null,
          "editor.findMatchHighlightForeground": "invalid",
        },
      }).colors;
      const unreadable = parseVsCodeThemeFile({
        type,
        colors: {
          ...base,
          "editor.findMatchBackground": "#ffffcc",
          "editor.findMatchForeground": "#ffffff",
          "editor.findMatchHighlightBackground": "#101020",
          "editor.findMatchHighlightForeground": "#111111",
        },
      }).colors;

      for (const colors of [missing, invalid, unreadable]) {
        assert.ok((
          contrastRatio(colors.searchMatchForeground, colors.searchMatchBackground)) >= (4.5));
        assert.ok((
          contrastRatio(colors.searchMatchActiveForeground, colors.searchMatchActiveBackground)) >= (4.5));
      }
      assert.equal(invalid.searchMatchBackground, missing.searchMatchBackground);
      assert.equal(invalid.searchMatchActiveBackground, missing.searchMatchActiveBackground);
      assert.notEqual(missing.searchMatchBackground, missing.searchMatchActiveBackground);
      assert.notEqual(missing.searchMatchBackground, missing.canvas);
      assert.notEqual(missing.searchMatchActiveBackground, missing.canvas);
    },
  );

  it("fills every role the file omits with a readable derived value", () => {
    const theme = parseVsCodeThemeFile(VSCODE_DARK);
    const colors = getThemeColorsForMode(theme, "dark")!;
    for (const value of Object.values(colors)) {
      assert.match(value, /^oklch\(/);
    }
    assert.ok((contrastRatio(colors.text, colors.canvas)) >= (4.5));
    assert.ok((contrastRatio(colors.sidebarForeground, colors.sidebar)) >= (4.5));
    assert.ok((
      contrastRatio(colors.messageActionForeground, colors.messageAction)) >= (4.5));
  });

  it("falls back to the editor background when the type is missing or odd", () => {
    const untyped = parseVsCodeThemeFile({
      name: "Untyped",
      colors: { "editor.background": "#fdfdfd", "editor.foreground": "#202020" },
    });
    assert.equal(untyped.appearance, "light");
    const hc = parseVsCodeThemeFile({
      name: "High contrast",
      type: "hc-light",
      colors: { "editor.background": "#ffffff" },
    });
    assert.equal(hc.appearance, "light");
  });

  itEach([
    ["dark", "#282828"],
    ["light", "#ffffff"],
  ] as const)(
    "keeps a dim status color's hue on a %s canvas instead of replacing it",
    (type, canvas) => {
      const theme = parseVsCodeThemeFile({
        name: "Gruvbox",
        type,
        colors: {
          "editor.background": canvas,
          "editorError.foreground": "#fb4934",
          "editorWarning.foreground": "#b57614",
        },
      });
      for (const [role, source] of [
        ["error", "#fb4934"],
        ["warning", "#b57614"],
      ] as const) {
        const imported = oklchParts(theme.colors[role]);
        assert.ok((contrastRatio(theme.colors[role], theme.colors.canvas)) >= (4.5));
        assert.ok((imported.chroma) > (0.1));
        // 8-bit sRGB can only approximate the source hue at the new lightness.
        assert.ok((
          Math.abs(imported.hue - oklchParts(toCanonicalThemeColor(source)!).hue)) < (2));
      }
    },
  );

  it("keeps the derived status color when the file hides its own", () => {
    const theme = parseVsCodeThemeFile({
      name: "Hidden squiggles",
      type: "dark",
      colors: { "editor.background": "#101010", "editorError.foreground": "#ff000000" },
    });
    assert.ok((oklchParts(theme.colors.error).chroma) > (0.1));
  });

  it("stays readable when the file replaces a surface but not its foreground", () => {
    const theme = parseVsCodeThemeFile({
      name: "Split",
      type: "dark",
      colors: {
        "editor.background": "#101010",
        "editor.foreground": "#f5f5f5",
        "sideBar.background": "#fafafa",
        "terminal.background": "#fbfbfb",
      },
    });
    assert.equal(asHex(theme.colors.sidebar), "#fafafa");
    assert.ok((
      contrastRatio(theme.colors.sidebarForeground, theme.colors.sidebar)) >= (4.5));
    assert.ok((
      contrastRatio(theme.colors.terminalForeground, theme.colors.terminalBackground)) >= (4.5));
  });

  it("reads wide-gamut color() notation", () => {
    const theme = parseVsCodeThemeFile({
      name: "Vibrant",
      type: "dark",
      colors: {
        "editor.background": "color(display-p3 0.039216 0.039216 0.039216)",
        "editor.foreground": "color(display-p3 0.980392 0.980392 0.980392)",
        focusBorder: "color(display-p3 0.308664 0.645271 1.000000)",
        "editor.selectionBackground": "color(display-p3 0.308664 0.645271 1.000000 / 0.300000)",
      },
    });
    assert.match(asHex(theme.colors.canvas), /^#0[89ab]/);
    assert.match(asHex(theme.colors.text), /^#f[a-f0-9]/);
    const accent = asHex(theme.colors.accent);
    const [red, green, blue] = [1, 3, 5].map((index) =>
      Number.parseInt(accent.slice(index, index + 2), 16),
    ) as [number, number, number];
    assert.ok((blue) > (200));
    assert.ok((blue) > (red));
    assert.ok((green) > (red));
  });

  it("pairs light and dark files from one family into dual-mode themes", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: {
          "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
          "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
          focusBorder: "#69b1ff",
        },
      });
    const themes = pairVsCodeThemes([
      make("github-dark", "dark"),
      make("github-light", "light"),
      make("github-dark-colorblind", "dark"),
      make("github-light-colorblind", "light"),
      make("github-dark-dimmed", "dark"),
    ]);

    const labels = themes.map((theme) => theme.label);
    assert.deepEqual(labels, ["Github", "Github Colorblind", "Github Dark Dimmed"]);
    const github = themes[0]!;
    assert.equal(github.appearance, "light");
    assert.notEqual(getThemeColorsForMode(github, "dark"), null);
    assert.equal(asHex(getThemeColorsForMode(github, "dark")!.canvas), "#101014");
    assert.equal(asHex(github.colors.canvas), "#fdfdfd");
    assert.equal(getThemeColorsForMode(themes[2]!, "light"), null);
  });

  it("does not guess when a family is ambiguous", () => {
    const make = (name: string, type: "light" | "dark") =>
      parseVsCodeThemeFile({
        name,
        type,
        colors: { "editor.background": type === "dark" ? "#101014" : "#fdfdfd" },
      });
    const themes = pairVsCodeThemes([
      make("solar-dark", "dark"),
      make("solar-dark-soft", "dark"),
      make("solar-light", "light"),
    ]);
    assert.deepEqual(themes.map((theme) => theme.label).sort(), ["Solar", "Solar Dark Soft"]);
  });

  it("tells same-named variants apart by their file names", () => {
    // Both Dracula theme files declare the same internal name.
    const dracula = (bg: string) =>
      parseVsCodeThemeFile({
        name: "Dracula",
        type: "dark",
        colors: { "editor.background": bg, "editor.foreground": "#f8f8f2" },
      });
    const themes = resolveThemeLabelCollisions([
      { theme: dracula("#282a36"), sourceName: "dracula.json" },
      { theme: dracula("#22232e"), sourceName: "dracula-soft.json" },
    ]);
    assert.deepEqual(themes.map((theme) => theme.label), ["Dracula", "Dracula Soft"]);
    assert.deepEqual(themes.map((theme) => theme.id), ["dracula", "dracula-soft"]);
    const numbered = resolveThemeLabelCollisions([
      { theme: dracula("#282a36") },
      { theme: dracula("#22232e") },
    ]);
    assert.deepEqual(numbered.map((theme) => theme.label), ["Dracula", "Dracula 2"]);
  });
});

describe("parseThemeJson", () => {
  it("reads the comments and trailing commas VS Code theme files carry", () => {
    const value = parseThemeJson(`{
      // Dark+ with a custom background
      "type": "dark",
      "colors": { "editor.background": "#1e1e1e", },
    }`);
    assert.equal(isVsCodeThemeFile(value), true);
    assert.equal(parseVsCodeThemeFile(value).appearance, "dark");
  });

  it("says where a broken file breaks", () => {
    assert.throws(() => parseThemeJson('{ "colors": '), /not valid JSON/);
  });
});

// Cairnly's additions to T3's mapping: hover and selection fills that show, and
// borders no harsher than an outline. Modelled on "Catppuccin Darker"
// (codelogix), whose list hover is its sidebar and whose borders are dividers.
describe("hover, selection and borders", () => {
  const darker = {
    name: "Darker",
    type: "dark",
    colors: {
      "editor.background": "#1a1a1a",
      "sideBar.background": "#141414",
      "list.hoverBackground": "#141414",
      "list.activeSelectionBackground": "#1a1a1a",
      "list.inactiveSelectionBackground": "#1a1a1a",
      "panel.border": "#585b70",
      "sideBar.border": "#585b70",
      "editor.foreground": "#cdd6f4",
    },
  };

  it("replaces a hover or selection fill that matches the surface under it", () => {
    const colors = getThemeColorsForMode(parseVsCodeThemeFile(darker), "dark")!;
    assert.ok(contrastRatio(colors.accentSurface, colors.canvas) >= 1.1);
    for (const role of ["sidebarRowHover", "sidebarRowActive", "sidebarRowSelected"] as const) {
      assert.ok(contrastRatio(colors[role], colors.sidebar) >= 1.1, role);
    }
  });

  it("softens a divider-strength border toward its surface", () => {
    const colors = getThemeColorsForMode(parseVsCodeThemeFile(darker), "dark")!;
    assert.ok(contrastRatio(colors.border, colors.canvas) <= 1.61);
    assert.ok(contrastRatio(colors.border, colors.canvas) >= 1.5, "still a visible outline");
    assert.ok(contrastRatio(colors.sidebarBorder, colors.sidebar) <= 1.61);
  });

  it("keeps a theme's own hover, selection and border when they already work", () => {
    const theme = parseVsCodeThemeFile({
      name: "Fine",
      type: "dark",
      colors: {
        "editor.background": "#1e1e2e",
        "sideBar.background": "#181825",
        "list.hoverBackground": "#313244",
        "panel.border": "#2a2b3c",
      },
    });
    const colors = getThemeColorsForMode(theme, "dark")!;
    assert.equal(asHex(colors.sidebarRowHover), "#313244");
    assert.equal(asHex(colors.border), "#2a2b3c");
  });
});
