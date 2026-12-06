import { expect, test, type Locator } from "@playwright/test";
import AxeBuilder from '@axe-core/playwright';

// Compare rendered pose properties, excluding per-instance SVG/clip-path IDs.
const pose = (svg: Locator) =>
  svg.evaluate((node) =>
    Array.from(node.querySelectorAll("g,path,ellipse")).map((part) => [
      part.getAttribute("transform"),
      part.getAttribute("opacity"),
      part.getAttribute("d"),
      part.getAttribute("style"),
    ]),
  );
const visibility = (svg: Locator) =>
  svg.evaluate((node) =>
    // Lottie stops updating paint attributes once it hides a zero-opacity
    // layer, and PropertyFactory ignores deltas <= 0.00001. Compare rendered
    // visibility at that precision, not cached attributes or float noise.
    Array.from(node.querySelectorAll("g")).map((part) =>
      part.style.display === "none"
        ? 0
        : Number(Number(part.getAttribute("opacity") ?? 1).toFixed(4)),
    ),
  );

test('typing moves only the Pet eyes without replacing the mascot animation', async ({ page }, info) => {
  await page.goto('/?floating');
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  const artwork = page.locator('.cairnling-pet svg');
  await expect(artwork).toBeVisible();
  await artwork.evaluate((node) => node.setAttribute('data-original-animation', 'true'));
  const eyes = artwork.locator('.cairnling-eye-gaze');
  await expect(eyes).toHaveCount(2, { timeout: 5000 });
  await input.fill('A');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  const start = await eyes.first().evaluate((node: SVGElement) => node.style.transform);
  await input.pressSequentially(' question for my Pet');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).not.toBe(start);
  await input.press('Home');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).toBe('translate(-5px, 4px)');
  expect(await eyes.last().evaluate((node: SVGElement) => node.style.transform)).toBe('translate(-5px, 4px)');
  await page.locator('.cairnling-pet').screenshot({ path: info.outputPath('typing-gaze-88.png') });
  await expect(artwork).toHaveAttribute('data-original-animation', 'true');
  await input.press('End');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).toBe('');
  await expect(artwork).toHaveAttribute('data-original-animation', 'true');
});

test('typing gaze clears for an empty draft and follows the full composer without replacing its task pose', async ({ page }) => {
  await page.goto('/?floating');
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).click();
  const actor = page.locator('.cairnling-actor');
  await expect(actor).toHaveAttribute('data-motion', 'working');
  await actor.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  const eye = page.locator('.cairnling-pet .cairnling-eye-gaze').first();
  await expect(eye).toBeAttached();
  await input.fill('A draft');
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  await input.fill('');
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).toBe('');
  await page.getByRole('button', { name: 'Invoke Pet shortcut', exact: true }).click();
  const composer = page.getByRole('textbox', { name: 'Conversation draft', exact: true });
  await composer.fill('A question in the full chat');
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  await expect(actor).toHaveAttribute('data-motion', 'working');
  await expect(actor.getByRole('status')).toHaveAccessibleName('1 active task');
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).toBe('');
});

test('typing gaze handles the shared contenteditable composer contract and clears on blur', async ({ page }) => {
  await page.goto('/?floating');
  await page.getByRole('button', { name: 'Invoke Pet shortcut', exact: true }).click();
  // Exercise the shared Lexical composer's DOM contract without mounting its
  // Runtime/chat dependencies in the native-window-boundary fixture.
  await page.locator('.cairnling-conversation').evaluate((node) => {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-composer-editor', '');
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('aria-label', 'Full composer');
    editor.style.width = '420px';
    editor.innerHTML = '<p><br></p>';
    wrapper.append(editor);
    node.replaceChildren(wrapper);
  });
  const editor = page.getByRole('textbox', { name: 'Full composer', exact: true });
  const eyes = page.locator('.cairnling-pet .cairnling-eye-gaze');
  await expect(eyes).toHaveCount(2);
  await editor.click();
  await page.keyboard.type('Hi');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  const start = await eyes.first().evaluate((node: SVGElement) => node.style.transform);
  await page.keyboard.type(' there, Pet');
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).not.toBe(start);
  expect(await eyes.last().evaluate((node: SVGElement) => node.style.transform)).toBe(await eyes.first().evaluate((node: SVGElement) => node.style.transform));
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).focus();
  await expect.poll(() => eyes.first().evaluate((node: SVGElement) => node.style.transform)).toBe('');
});

test('typing gaze settles after a pause and respects live reduced motion', async ({ page }) => {
  await page.goto('/?floating');
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  const eye = page.locator('.cairnling-pet .cairnling-eye-gaze').first();
  await expect(eye).toBeAttached({ timeout: 5000 });
  await input.fill('Read this question');
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).not.toBe('');
  await expect.poll(() => eye.evaluate((node: SVGElement) => node.style.transform)).toBe('');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const still = page.locator('.cairnling-pet img');
  await expect(still).toBeVisible();
  await still.evaluate((node) => node.setAttribute('data-original-still', 'true'));
  await input.pressSequentially(' with no movement');
  await expect(still).toHaveAttribute('data-original-still', 'true');
  await expect(page.locator('.cairnling-pet svg')).toHaveCount(0);
  await expect(input).toHaveValue('Read this question with no movement');
});

test("sleep and typing render on initial load without a click or prop update", async ({
  page,
}) => {
  await page.setViewportSize({ width: 680, height: 380 });
  await page.goto("/");
  await page.bringToFront();
  await expect(page.locator(".motion-grid svg")).toHaveCount(8);
  const sample = (motion: string) =>
    page
      .locator(".motion-grid article")
      .filter({ hasText: motion })
      .locator("svg");
  const idle = await visibility(sample("idle"));
  await expect.poll(() => visibility(sample("working"))).not.toEqual(idle);
  await expect.poll(() => visibility(sample("sleep"))).not.toEqual(idle);
  await expect.poll(() => visibility(sample("waiting"))).not.toEqual(idle);
  expect(await visibility(sample("waiting"))).not.toEqual(await visibility(sample("working")));
});

test("Pet shows a live task count without hover, keeps it readable with motion off, and clears when idle", async ({ page }, info) => {
  await page.goto('/?floating');
  await page.bringToFront();
  const actor = page.locator('.cairnling-actor');
  const badge = actor.getByRole('status');
  await expect(badge).toHaveCount(0);
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).click();
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAccessibleName('1 active task');
  await expect(badge.locator('[aria-hidden=true]')).toHaveText('1');
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).click();
  await expect(badge).toHaveAccessibleName('2 active tasks');
  await actor.screenshot({ path: info.outputPath('working-count-88.png') });
  const actorBounds = (await actor.boundingBox())!;
  const badgeBounds = (await badge.boundingBox())!;
  expect(badgeBounds.x).toBeGreaterThanOrEqual(actorBounds.x);
  expect(badgeBounds.x + badgeBounds.width).toBeLessThanOrEqual(actorBounds.x + actorBounds.width);
  expect(badgeBounds.y + badgeBounds.height).toBeLessThanOrEqual(actorBounds.y + actorBounds.height);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(actor.locator('.cairnling-pet img')).toBeVisible();
  await expect(badge).toHaveAccessibleName('2 active tasks');
  await page.getByRole('button', { name: 'Finish Pet task', exact: true }).click();
  await expect(badge).toHaveAccessibleName('1 active task');
  await page.getByRole('button', { name: 'Set unread to 123', exact: true }).click();
  await expect(actor).toHaveAttribute('data-motion', 'waiting');
  await expect(badge).toHaveAccessibleName('1 active task');
  await page.getByRole('button', { name: 'Set running to 120', exact: true }).click();
  await expect(badge).toHaveAccessibleName('120 active tasks');
  await expect(badge.locator('[aria-hidden=true]')).toHaveText('99+');
  await page.getByRole('button', { name: 'Finish Pet task', exact: true }).click();
  await expect(badge).toHaveAccessibleName('119 active tasks');
  await page.reload();
  await expect(badge).toHaveCount(0);
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).click();
  await page.getByRole('button', { name: 'Finish Pet task', exact: true }).click();
  await expect(badge).toHaveCount(0);
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
});

test('task-count badge uses theme colors, pluralized labels and survives disabled animation', async ({ page }, info) => {
  await page.goto('/');
  await page.bringToFront();
  const actor = page.locator('.cairnling-actor');
  const badge = actor.getByRole('status');
  await page.locator('[data-action=working]').click();
  await expect(badge).toHaveAccessibleName('1 active task');
  await page.locator('[data-action=add-task]').click();
  await expect(badge).toHaveAccessibleName('2 active tasks');
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.locator('[data-action=theme]').click();
    const results = await new AxeBuilder({ page }).include('.cairnling-actor')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(results.violations).toEqual([]);
    await actor.screenshot({ path: info.outputPath(`working-count-88-${theme}.png`) });
  }
  await page.getByRole('switch', { name: 'Animate Pet', exact: true }).click();
  await expect(actor.locator('.cairnling-pet img')).toBeVisible();
  await expect(badge).toHaveAccessibleName('2 active tasks');
  await page.locator('[data-action=complete]').click();
  await expect(badge).toHaveAccessibleName('1 active task');
  await page.locator('[data-action=language]').click();
  await expect(badge).toHaveAccessibleName('1 个任务正在运行');
  await page.locator('[data-action=working]').click();
  await expect(badge).toHaveCount(0);
});

test("real notification rows drive the waiting pose and clear it when input is resolved", async ({ page }) => {
  await page.goto("/?floating");
  const actor = page.locator(".cairnling-actor");
  await page.getByRole("button", { name: "Set unread to 123", exact: true }).click();
  await expect(actor).toHaveAttribute("data-motion", "waiting");
  await page.locator(".cairnling-pet").hover();
  await expect(actor).toHaveAttribute("data-motion", "waiting");
  await page.getByRole("button", { name: "Set unread to 0", exact: true }).click();
  await expect(actor).toHaveAttribute("data-motion", "idle");
});

test("reduced motion renders distinct static task poses without loading Lottie", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const sample = (motion: string) => page.locator(".motion-grid article").filter({ hasText: motion }).locator("img");
  await expect(sample("working")).toBeVisible();
  await expect(sample("waiting")).toBeVisible();
  expect(await sample("waiting").getAttribute("src")).not.toEqual(await sample("working").getAttribute("src"));
  expect(await sample("working").getAttribute("src")).not.toEqual(await sample("idle").getAttribute("src"));
  await expect(page.locator(".motion-grid svg")).toHaveCount(0);
});

test("pause preserves sleeping, typing and waiting frames, then resumes their loops", async ({
  page,
}, info) => {
  await page.clock.install();
  await page.goto("/");
  await page.bringToFront();
  const working = page
    .locator(".motion-grid article")
    .filter({ hasText: "working" })
    .locator("svg");
  const sleeping = page
    .locator(".motion-grid article")
    .filter({ hasText: "sleep" })
    .locator("svg");
  const waiting = page.locator(".motion-grid article").filter({ hasText: "waiting" }).locator("svg");
  await expect(working).toBeVisible();
  await expect(sleeping).toBeVisible();
  await expect(waiting).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
  await page.clock.runFor(560);
  const before = await Promise.all([pose(working), pose(sleeping), pose(waiting)]);
  await page.getByRole("button", { name: "Pause loops", exact: true }).click();
  const paused = await Promise.all([pose(working), pose(sleeping), pose(waiting)]);
  expect(paused).toEqual(before);
  await page.clock.runFor(900);
  expect(await Promise.all([pose(working), pose(sleeping), pose(waiting)])).toEqual(paused);
  await page
    .locator(".motion-grid")
    .screenshot({ path: info.outputPath("poses-paused.png") });
  await page.getByRole("button", { name: "Play loops", exact: true }).click();
  await page.clock.runFor(300);
  expect(await pose(working)).not.toEqual(paused[0]);
  expect(await pose(sleeping)).not.toEqual(paused[1]);
  expect(await pose(waiting)).not.toEqual(paused[2]);
});

test("waiting interrupts work, holds until resolved, and resumes work at native size", async ({ page }, info) => {
  await page.clock.install();
  await page.goto("/");
  await page.bringToFront();
  const actor = page.locator(".cairnling-actor");
  const pet = page.locator(".cairnling-pet");
  await expect(pet.locator("svg")).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
  await page.locator("[data-action=working]").click();
  await expect(actor).toHaveAttribute("data-motion", "working");
  await page.clock.runFor(400);
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.locator("[data-action=theme]").click();
    await actor.screenshot({ path: info.outputPath(`working-88-${theme}.png`) });
    await page.locator("[data-action=waiting]").click();
    await expect(actor).toHaveAttribute("data-motion", "waiting");
    await expect(pet).toHaveAccessibleDescription(/Waiting for input/);
    await page.clock.runFor(400);
    await actor.screenshot({ path: info.outputPath(`waiting-88-${theme}.png`) });
    await page.clock.fastForward(65_000);
    await expect(actor).toHaveAttribute("data-motion", "waiting");
    await pet.hover();
    await expect(actor).toHaveAttribute("data-motion", "waiting");
    const box = (await pet.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + 20, box.y + 20, { steps: 3 });
    await expect(actor).toHaveAttribute("data-motion", "held");
    await page.mouse.up();
    await expect(actor).toHaveAttribute("data-motion", "waiting");
    await page.locator("[data-action=waiting]").click();
    await expect(actor).toHaveAttribute("data-motion", "working");
    await page.clock.runFor(400);
  }
  // A rapid resolve before entry has settled must not replay the old loop.
  await page.locator("[data-action=waiting]").click();
  await page.locator("[data-action=waiting]").click();
  await page.clock.runFor(600);
  await expect(actor).toHaveAttribute("data-motion", "working");
  await page.locator("[data-action=waiting]").click();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(actor).toHaveAttribute("data-motion", "waiting");
  await expect(pet.locator("img")).toBeVisible();
  await expect(pet.locator("svg")).toHaveCount(0);
  await actor.screenshot({ path: info.outputPath("waiting-88-reduced-motion.png") });
  await expect(page.getByTestId("ghost-invocations")).toHaveText("0");
});

test("a task transitions to typing, loops, and a drag immediately interrupts it without replaying old clips", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/");
  await page.bringToFront();
  const actor = page.locator(".cairnling-actor");
  const pet = page.locator(".cairnling-pet");
  const sample = (motion: string) =>
    page
      .locator(".motion-grid article")
      .filter({ hasText: motion })
      .locator("svg");
  await expect(pet.locator("svg")).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 200));
  // Retarget before the entry finishes: no pending typing clip may play later.
  await page.locator("[data-action=working]").click();
  await page.locator("[data-action=working]").click();
  await page.clock.runFor(600);
  expect(await visibility(pet.locator("svg"))).toEqual(
    await visibility(sample("idle")),
  );
  await page.locator("[data-action=working]").click();
  await expect(actor).toHaveAttribute("data-motion", "working");
  await page.clock.runFor(400);
  // Each working loop has its own cursor/dot phase; exact alpha equality
  // between separately mounted players is not a pose invariant.
  expect(await visibility(pet.locator("svg"))).not.toEqual(
    await visibility(sample("idle")),
  );
  const typing = await pose(pet.locator("svg"));
  await page.clock.runFor(240);
  expect(await pose(pet.locator("svg"))).not.toEqual(typing);
  await pet.scrollIntoViewIfNeeded();
  const box = (await pet.boundingBox())!;
  await page.mouse.move(box.x + 44, box.y + 44);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, box.y + 20, { steps: 3 });
  await expect(actor).toHaveAttribute("data-motion", "held");
  await page.clock.runFor(700);
  await expect(actor).toHaveAttribute("data-motion", "held");
  expect(await visibility(pet.locator("svg"))).toEqual(
    await visibility(sample("held")),
  );
  await page.mouse.up();
  await expect(actor).toHaveAttribute("data-motion", "working");
  await page.clock.runFor(400);
  expect(await visibility(pet.locator("svg"))).not.toEqual(
    await visibility(sample("idle")),
  );
  await expect(page.getByTestId("ghost-invocations")).toHaveText("0");
});
