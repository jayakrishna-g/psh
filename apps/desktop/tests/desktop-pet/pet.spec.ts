import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const storageKey = "cairnling:isolated-preview:v1";
const actor = (page: Page) => page.locator(".cairnling-actor");
const pet = (page: Page) => page.locator(".cairnling-pet");
const settings = (page: Page) =>
  page.getByRole("region", { name: "Production pet settings" });
const position = (page: Page) =>
  actor(page).evaluate((node) => {
    const transform = new DOMMatrix(getComputedStyle(node).transform);
    return { x: transform.m41, y: transform.m42 };
  });
const saved = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), storageKey);
async function open(page: Page) {
  await page.goto("/");
  await page.bringToFront();
  await page.evaluate(() => document.fonts.ready);
  await expect(actor(page)).toBeVisible();
  await expect(actor(page)).toHaveAttribute("data-paused", "false");
}
async function menu(page: Page) {
  await pet(page).focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.getByRole("menu").evaluate(async (node) => {
    await Promise.all(
      node
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished),
    );
  });
}
async function drag(page: Page, dx: number, dy: number) {
  await pet(page).scrollIntoViewIfNeeded();
  const box = (await pet(page).boundingBox())!;
  expect(
    await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".cairnling-pet"),
      { x: box.x + 40, y: box.y + 44 },
    ),
  ).toBe(true);
  await page.mouse.move(box.x + 40, box.y + 44);
  await page.mouse.down();
  // Playwright preserves buttons: 1 between mouse.down and mouse.up.
  await page.mouse.move(box.x + 40 + dx, box.y + 44 + dy, { steps: 8 });
}

test("all eight vector poses render; production controls are accessible in light and dark", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page);
  await expect(page.locator(".motion-grid svg")).toHaveCount(8);
  for (const svg of await page.locator(".motion-grid svg").all()) {
    expect(await svg.locator("path").count()).toBeGreaterThan(20);
  }
  await expect(
    settings(page).getByRole("switch", { name: "Show Pet" }),
  ).toBeChecked();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") {
      await page.locator("[data-action=theme]").click();
      await page.evaluate(async () => {
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Infinity)
            .map((a) => a.finished),
        );
      });
    }
    await menu(page);
    const results = await new AxeBuilder({ page })
      .include(".settings-preview")
      .include(".cairnling-actor")
      .include("[role=menu]")
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(results.violations).toEqual([]);
    await page.screenshot({
      path: info.outputPath(`${theme}.png`),
      fullPage: true,
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.locator(".cairnling-menu-trigger")).toBeFocused();
  }
  expect(errors).toEqual([]);
});

test("pointer dragging persists, clamps, and never opens Ghost", async ({
  page,
}) => {
  await open(page);
  const before = await position(page);
  await drag(page, -170, -75);
  await expect(actor(page)).toHaveAttribute("data-motion", "held");
  await page.mouse.up();
  await expect(actor(page)).toHaveAttribute("data-motion", "idle");
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  const after = await position(page);
  expect(after.x).toBeCloseTo(before.x - 170, 0);
  expect(after.y).toBeCloseTo(before.y - 75, 0);
  await page.reload();
  await expect.poll(() => position(page)).toEqual(after);
  await drag(page, -1500, -1500);
  await page.mouse.up();
  expect(await position(page)).toEqual({ x: 0, y: 0 });
  expect((await saved(page)).position).toEqual({ x: 0, y: 0 });
});

test("hover greets with the wave pose, then returns to idle", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await pet(page).hover();
  await expect(actor(page)).toHaveAttribute("data-motion", "curious");
  await page.clock.fastForward(1_600);
  await expect(actor(page)).toHaveAttribute("data-motion", "idle");
});

test("keyboard focus greets with the same wave pose", async ({ page }) => {
  await open(page);
  await pet(page).focus();
  await expect(actor(page)).toHaveAttribute("data-motion", "curious");
});

test("Escape and lost capture cancel dragging without persisting; keyboard interaction still works", async ({
  page,
}) => {
  await open(page);
  const before = await position(page);
  const preference = await saved(page);
  await drag(page, -120, -50);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await position(page)).toEqual(before);
  expect(await saved(page)).toEqual(preference);
  await pet(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await drag(page, -90, -40);
  await pet(page).dispatchEvent("lostpointercapture", { pointerId: 1 });
  await page.mouse.up();
  expect(await position(page)).toEqual(before);
  expect(await saved(page)).toEqual(preference);
});

test("keyboard movement, reset, menu actions and hide/restore remain usable", async ({
  page,
}) => {
  await open(page);
  const before = await position(page);
  await pet(page).focus();
  await page.keyboard.press("Control+ArrowLeft");
  expect(await position(page)).toEqual(before);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+ArrowUp");
  expect(await position(page)).toEqual({ x: before.x - 16, y: before.y - 48 });
  await page.keyboard.press("Home");
  expect(await position(page)).toEqual(before);
  await menu(page);
  await page.getByRole("menuitem", { name: "Open Pet" }).click();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('1');
  await menu(page);
  await page
    .getByRole("menuitem", { name: "Hide Pet", exact: true })
    .click();
  await expect(actor(page)).toHaveCount(0);
  await page.reload();
  await expect(
    settings(page).getByRole("switch", { name: "Show Pet" }),
  ).not.toBeChecked();
  await settings(page).getByRole("switch", { name: "Show Pet" }).click();
  await expect(actor(page)).toBeVisible();
});

test("manual animation-off and live system reduced motion use static art and retain preferences", async ({
  page,
}) => {
  await open(page);
  const animations = settings(page).getByRole("switch", {
    name: "Animate Pet",
  });
  await animations.click();
  await expect(pet(page).locator("img")).toHaveCount(1);
  await expect(pet(page).locator("svg")).toHaveCount(0);
  await expect(settings(page).getByRole("switch", { name: "Let Cairnling wander" })).toHaveCount(0);
  const before = await saved(page);
  expect(before.animations).toBe(false);
  expect(before.roaming).toBe(true);
  await pet(page).click();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.reload();
  await expect(animations).not.toBeChecked();
  await animations.click();
  await expect(pet(page).locator("svg")).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(animations).toBeDisabled();
  await expect(animations).not.toBeChecked();
  await expect(pet(page).locator("img")).toHaveCount(1);
  expect((await saved(page)).animations).toBe(true);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(animations).toBeEnabled();
  await expect(animations).toBeChecked();
  await expect(pet(page).locator("svg")).toHaveCount(1);
});

test("display settings persist shortcut-only mode and keep mascot opt-out independent", async ({ page }) => {
  await open(page);
  const always = settings(page).getByRole('radio', { name: 'Always show Pet', exact: true });
  const shortcut = settings(page).getByRole('radio', { name: 'Show on shortcut', exact: true });
  await expect(always).toBeChecked();
  await shortcut.click();
  await expect(shortcut).toBeChecked();
  expect((await saved(page)).displayMode).toBe('shortcut');
  await page.reload();
  await expect(shortcut).toBeChecked();
  await settings(page).getByRole('switch', { name: 'Show Pet' }).click();
  await expect(shortcut).toBeDisabled();
  await settings(page).getByRole('switch', { name: 'Show Pet' }).click();
  await expect(shortcut).toBeChecked();
  await always.focus();
  await page.keyboard.press('Space');
  await expect(always).toBeChecked();
  expect((await saved(page)).displayMode).toBe('always');
});

test("quiet time walks and naps; user input and task activity stop roaming", async ({
  page,
}) => {
  await page.clock.install();
  await open(page);
  await page.mouse.move(1, 1);
  const before = await position(page);
  await page.clock.fastForward(14_100);
  await expect(actor(page)).toHaveAttribute("data-motion", "walk");
  await page.clock.runFor(240);
  expect((await position(page)).x).toBeLessThan(before.x - 5);
  await page.getByRole("textbox").fill("A focused task");
  await expect(actor(page)).toHaveAttribute("data-motion", "idle");
  await page.locator("[data-action=working]").click();
  await expect(actor(page)).toHaveAttribute("data-motion", "working");
  const workingPosition = await position(page);
  await page.clock.fastForward(20_000);
  expect(await position(page)).toEqual(workingPosition);
  await page.locator("[data-action=complete]").click();
  await expect(actor(page)).toHaveAttribute("data-motion", "celebrate");
  await page.clock.fastForward(1500);
  await expect(actor(page)).toHaveAttribute("data-motion", "idle");
  await page.mouse.move(1, 1);
  await page.clock.fastForward(60_100);
  await expect(actor(page)).toHaveAttribute("data-motion", "sleep");
});

test("visibility suspension and tiny canvas hide safely, then resume without teleporting", async ({
  page,
}) => {
  await page.clock.install();
  await open(page);
  const before = await position(page);
  // Simulates the browser visibility event without launching or minimizing Electron.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(actor(page)).toHaveAttribute("data-paused", "true");
  await page.clock.fastForward(120_000);
  expect(await position(page)).toEqual(before);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(actor(page)).toHaveAttribute("data-paused", "false");
  await expect(actor(page)).toHaveAttribute("data-motion", "idle");
  expect(await position(page)).toEqual(before);
  await page.locator(".demo").evaluate((node) => {
    node.style.height = "150px";
  });
  await page.clock.runFor(32);
  await expect(actor(page)).toBeHidden();
  await page.locator(".demo").evaluate((node) => {
    node.style.height = "345px";
  });
  await page.clock.runFor(32);
  await expect(actor(page)).toBeVisible();
  expect(await position(page)).toEqual(before);
});

test("Chinese settings and menu fit a narrow window", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 480, height: 1100 });
  await open(page);
  await page.locator("[data-action=language]").click();
  await expect(
    settings(page).getByRole("switch", { name: "显示宠物" }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    480,
  );
  await menu(page);
  const box = (await page.getByRole("menu").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(12);
  expect(box.x + box.width).toBeLessThanOrEqual(468);
  const results = await new AxeBuilder({ page })
    .include(".settings-preview")
    .include("[role=menu]")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
  await page.screenshot({
    path: info.outputPath("chinese-narrow.png"),
    fullPage: true,
  });
});

test("a failed animation chunk falls back to static art without losing controls", async ({
  page,
}) => {
  await page.route("**/AnimatedPet.tsx*", (route) => route.abort());
  await page.route("**/AnimatedPet-*.js", (route) => route.abort());
  await open(page);
  await expect(pet(page).locator("img")).toHaveCount(1);
  await menu(page);
  await page
    .getByRole("menuitem", { name: "Hide Pet", exact: true })
    .click();
  await expect(actor(page)).toHaveCount(0);
  await expect(settings(page)).toBeVisible();
});

test("pointer cancellation restores position and resizing keeps the pet within its canvas", async ({
  page,
}) => {
  await open(page);
  const before = await position(page);
  await drag(page, -80, -40);
  await expect(actor(page)).toHaveAttribute("data-motion", "held");
  await pet(page).dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  expect(await position(page)).toEqual(before);
  await page.setViewportSize({ width: 720, height: 1000 });
  await expect
    .poll(async () => {
      const [stage, petBox] = await Promise.all([
        page.getByTestId("cairnling-stage").boundingBox(),
        pet(page).boundingBox(),
      ]);
      return (
        !!stage &&
        !!petBox &&
        petBox.x >= stage.x &&
        petBox.y >= stage.y &&
        petBox.x + petBox.width <= stage.x + stage.width + 1 &&
        petBox.y + petBox.height <= stage.y + stage.height + 1
      );
    })
    .toBe(true);
});

test("right-click menu remains usable at the upper-left edge at 2x display density", async ({
  browser,
}) => {
  const context = await browser.newContext({
    baseURL: "http://127.0.0.1:4181",
    viewport: { width: 800, height: 1000 },
    deviceScaleFactor: 2,
  });
  try {
    const page = await context.newPage();
    await open(page);
    await drag(page, -1500, -1500);
    await page.mouse.up();
    await pet(page).click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    const box = (await page.getByRole("menu").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(12);
    expect(box.y).toBeGreaterThanOrEqual(12);
    expect(box.x + box.width).toBeLessThanOrEqual(788);
    await page.keyboard.press("Escape");
    await expect(page.locator(".cairnling-menu-trigger")).toBeFocused();
  } finally {
    await context.close();
  }
});
