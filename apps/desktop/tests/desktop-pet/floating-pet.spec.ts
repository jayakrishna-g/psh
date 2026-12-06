import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/?floating');
});

test('the compiled auxiliary-window styles keep pet and Ghost backgrounds transparent', async ({ page }) => {
  for (const kind of ['pet', 'ghost']) {
    await page.evaluate((kind) => {
      document.documentElement.className = `cairnly-${kind}-window`;
    }, kind);
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
});

test('the pet fits its tiny native window and remains active without focus', async ({ page }) => {
  const actor = page.locator('.cairnling-actor');
  await expect(actor).toBeVisible();
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
  await expect(actor).toHaveAttribute('data-paused', 'false');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(actor).toHaveAttribute('data-paused', 'true');
});

test('dragging and keyboard move the OS window, not the actor inside it', async ({ page }) => {
  const pet = page.locator('.cairnling-pet');
  const box = (await pet.boundingBox())!;
  const before = await page.locator('.cairnling-actor').getAttribute('style');
  await page.mouse.move(box.x + 35, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 85, box.y + 60);
  await page.mouse.up();
  await expect(page.getByTestId('window-position')).toHaveText('{"x":550,"y":420}');
  await expect(page.locator('.cairnling-actor')).toHaveAttribute('style', before!);
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await pet.press('ArrowLeft');
  await expect(page.getByTestId('window-position')).toHaveText('{"x":534,"y":420}');
  await pet.press('Home');
  await expect(page.getByTestId('window-position')).toHaveText('{"x":500,"y":400}');
});

test('a drag survives the window changing size under it, as on a scaled Windows display', async ({ page }) => {
  const pet = page.locator('.cairnling-pet');
  const box = (await pet.boundingBox())!;
  await page.mouse.move(box.x + 35, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 50);
  // Windows rounds a scaled window's size differently as it moves.
  await page.getByTestId('cairnling-stage').evaluate((stage: HTMLElement) => { stage.style.width = `${stage.clientWidth + 1}px`; });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.mouse.move(box.x + 85, box.y + 60);
  await page.mouse.up();
  await expect(page.getByTestId('window-position')).toHaveText('{"x":550,"y":420}');
});

test('click and keyboard activation leave the chat closed even with reduced motion', async ({ page }) => {
  const pet = page.locator('.cairnling-pet');
  await pet.click();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await pet.press('Enter');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pet.press('Space');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await expect(page.getByTestId('native-menu')).toHaveText('null');
});

test('right click uses the native menu boundary and Hide disables the pet', async ({ page }) => {
  await page.locator('.cairnling-pet').click({ button: 'right' });
  await expect(page.getByTestId('native-menu')).toContainText('Hide Pet');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByRole('button', { name: 'Native hide' }).click();
  await expect(page.locator('.cairnling-actor')).toBeHidden();
});
