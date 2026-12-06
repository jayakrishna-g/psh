import { expect, test, type Page } from '@playwright/test';

const settings = (page: Page) => page.getByRole('region', { name: 'Production pet settings' });
const shortcut = (page: Page) => settings(page).getByRole('button', { name: 'Keyboard shortcut', exact: true });
const savedKey = 'pet-settings-test:shortcut';
const defaultShortcut = 'CommandOrControl+Shift+Space';

test.beforeEach(async ({ page }) => {
  // Only Electron IPC is replaced; exercise the production settings and query cache.
  await page.addInitScript(({ savedKey, defaultShortcut }) => {
    window.electronAPI = {
      getGhostModeShortcut: async () => {
        if (localStorage.getItem('pet-settings-test:load-error')) throw new Error('Offline');
        return { accelerator: localStorage.getItem(savedKey) ?? defaultShortcut, registered: true, error: null };
      },
      setGhostModeShortcut: async (accelerator: string) => {
        const mode = localStorage.getItem('pet-settings-test:save-error');
        if (mode === 'transport') throw new Error('Connection lost');
        if (mode === 'conflict') return {
          accelerator: localStorage.getItem(savedKey) ?? defaultShortcut,
          registered: true,
          error: 'This shortcut is unavailable. Another application may be using it.',
        };
        localStorage.setItem(savedKey, accelerator);
        return { accelerator, registered: true, error: null };
      },
    } as typeof window.electronAPI;
  }, { savedKey, defaultShortcut });
});

test('Pet settings keep relevant controls and configure a persistent toggle shortcut', async ({ page }) => {
  await page.goto('/');
  await expect(shortcut(page)).toBeVisible();
  await expect(settings(page).getByText('Press once to open Pet, again to dismiss it.')).toBeVisible();
  await expect(settings(page).getByRole('heading', { name: 'Cairnling · Desktop pet' })).toHaveCount(0);
  await expect(settings(page).getByRole('switch', { name: 'Let Cairnling wander' })).toHaveCount(0);
  await shortcut(page).click();
  await expect(shortcut(page)).toHaveText('Press keys…');
  await page.keyboard.press('Control+Shift+Y');
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), savedKey)).toBe('Control+Shift+Y');
  await expect(shortcut(page)).toContainText('Y');
  await page.reload();
  await expect(shortcut(page)).toContainText('Y');
  await settings(page).getByRole('switch', { name: 'Show Pet' }).click();
  await expect(shortcut(page)).toBeEnabled();
  await settings(page).getByRole('button', { name: 'Reset to default', exact: true }).click();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), savedKey)).toBe(defaultShortcut);
  await expect(shortcut(page)).toContainText('Space');
});

test('shortcut capture ignores bare keys and modifiers, and Escape, Tab or blur cancel editing', async ({ page }) => {
  await page.goto('/');
  await shortcut(page).click();
  await page.keyboard.press('Control');
  await page.keyboard.press('Y');
  await expect(shortcut(page)).toHaveText('Press keys…');
  await page.keyboard.press('Escape');
  await expect(shortcut(page)).toContainText('Space');
  await shortcut(page).click();
  await page.keyboard.press('Tab');
  await expect(shortcut(page)).not.toBeFocused();
  await expect(shortcut(page)).toContainText('Space');
  await shortcut(page).click();
  await settings(page).getByRole('switch', { name: 'Animate Pet' }).click();
  await expect(shortcut(page)).toContainText('Space');
  expect(await page.evaluate((key) => localStorage.getItem(key), savedKey)).toBeNull();
});

for (const failure of ['conflict', 'transport']) {
  test(`a ${failure} error keeps the saved shortcut and allows retry`, async ({ page }) => {
    await page.goto('/');
    await page.evaluate((mode) => localStorage.setItem('pet-settings-test:save-error', mode), failure);
    await shortcut(page).click();
    await page.keyboard.press('Control+Shift+Y');
    await expect(settings(page).getByRole('alert')).toContainText(failure === 'conflict' ? 'unavailable' : 'Connection lost');
    await expect(shortcut(page)).toContainText('Space');
    expect(await page.evaluate((key) => localStorage.getItem(key), savedKey)).toBeNull();
    await page.evaluate(() => localStorage.removeItem('pet-settings-test:save-error'));
    await shortcut(page).click();
    await page.keyboard.press('Control+Shift+Y');
    await expect(shortcut(page)).toContainText('Y');
    await expect(settings(page).getByRole('alert')).toHaveCount(0);
  });
}

test('shortcut load errors are visible and can be retried without assuming the default', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('pet-settings-test:load-error', 'true'));
  await page.reload();
  await expect(settings(page).getByRole('alert')).toBeVisible();
  await expect(shortcut(page)).toHaveText('Retry');
  await page.evaluate(() => localStorage.removeItem('pet-settings-test:load-error'));
  await shortcut(page).click();
  await expect(shortcut(page)).toContainText('Space');
  await expect(settings(page).getByRole('alert')).toHaveCount(0);
});
