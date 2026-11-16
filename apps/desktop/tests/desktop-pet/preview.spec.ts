import { expect, test } from '@playwright/test';

test('the preview initializes semantic colors and reapplies them when the canvas mode changes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Production pet settings' })).toBeVisible();
  const root = page.locator('html');
  const background = () => root.evaluate((node: HTMLElement) => node.style.getPropertyValue('--background'));
  await expect.poll(background).not.toBe('');
  const lightBackground = await background();
  await expect(root).not.toHaveClass(/\bdark\b/);
  await page.getByRole('button', { name: 'Dark canvas', exact: true }).click();
  await expect(root).toHaveClass(/\bdark\b/);
  await expect.poll(background).not.toBe(lightBackground);
  await page.getByRole('button', { name: 'Light canvas', exact: true }).click();
  await expect(root).not.toHaveClass(/\bdark\b/);
  await expect.poll(background).toBe(lightBackground);
  expect(errors).toEqual([]);
});
