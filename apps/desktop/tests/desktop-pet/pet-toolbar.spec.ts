import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

test.beforeEach(async ({ page }) => { await page.goto('/?floating'); });

test('unavailable Runtime activity hides exact counts and does not claim zero waiting tasks', async ({ page }) => {
  await page.getByRole('button', { name: 'Start Pet task', exact: true }).click();
  await expect(page.getByRole('status', { name: '1 active task', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Toggle Runtime availability', exact: true }).click();
  await expect(page.getByRole('status', { name: '1 active task', exact: true })).toHaveCount(0);
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Notifications', exact: true }).getByRole('status')).toHaveText('Agent activity unavailable');
  await expect(page.getByText('No tasks need your input.', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle Runtime availability', exact: true }).click();
  await expect(page.getByRole('status', { name: '1 active task', exact: true })).toBeVisible();
  await expect(page.getByText('No tasks need your input.', { exact: true })).toBeVisible();
});

test('a Pet-only input request appears in the bell with No project and opens that task', async ({ page }) => {
  await page.getByRole('button', { name: 'Set Pet input request', exact: true }).click();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: '1 tasks need attention', exact: true }).click();
  const task = page.getByRole('button', { name: 'Choose a folder for Pet No project' });
  await expect(task).toBeVisible();
  await expect(page.getByTestId('native-menu')).toHaveText('null');
  await task.click();
  await expect(page.getByTestId('opened-task')).toHaveText('pet-input');
  await page.getByRole('button', { name: 'Resolve Pet input request', exact: true }).click();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(task).toHaveCount(0);
});

test('switching panels preserves the compact input and notification DOM with explicit focus restoration', async ({ page }) => {
  await page.locator('.cairnling-pet').hover();
  const toolbar = page.getByRole('group', { name: 'Pet actions' });
  const newChat = toolbar.getByRole('button', { name: 'New chat', exact: true });
  const bell = toolbar.getByRole('button', { name: 'Notifications', exact: true });
  await newChat.click();
  const artwork = page.locator('.cairnling-pet .cairnling-art svg');
  await expect(artwork).toBeVisible();
  await artwork.evaluate((node) => node.setAttribute('data-original-animation', 'true'));
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  await input.fill('Keep this question and its selection');
  await input.evaluate((node) => node.setAttribute('data-original-input', 'true'));
  await page.locator('input[type=file]').setInputFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('Context') });
  await input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(5, 17));
  await bell.click();
  const notifications = page.getByRole('dialog', { name: 'Notifications', exact: true });
  await notifications.evaluate((node) => node.setAttribute('data-original-panel', 'true'));
  await expect(page.getByRole('button', { name: 'Close notifications', exact: true })).toBeFocused();
  await expect(page.locator('[data-original-input=true]')).toHaveCount(1);
  await expect(page.locator('[data-original-input=true]')).toBeHidden();
  for (let i = 0; i < 3; i++) {
    await newChat.click();
    await expect(input).toHaveAttribute('data-original-input', 'true');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Keep this question and its selection');
    expect(await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([5, 17]);
    await expect(artwork).toHaveAttribute('data-original-animation', 'true');
    await expect(page.getByRole('button', { name: 'Remove context.txt', exact: true })).toBeVisible();
    await expect(page.locator('[data-original-panel=true]')).toBeHidden();
    await bell.click();
    await expect(notifications).toHaveAttribute('data-original-panel', 'true');
    await expect(page.getByRole('button', { name: 'Close notifications', exact: true })).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await newChat.click();
  await expect(input).toHaveAttribute('data-original-input', 'true');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
});

test('a panel switch from main closes the quick chat\'s attachment menu', async ({ page }) => {
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('group', { name: 'Pet actions' }).getByRole('button', { name: 'New chat', exact: true }).click();
  await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Upload files', exact: true })).toBeVisible();
  // The Pet shortcut switches panels from main, with no click outside the menu
  // (which hides the rest of the page from the accessibility tree meanwhile).
  await page.locator('button', { hasText: 'Invoke Pet shortcut' }).evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.getByRole('menuitem', { name: 'Upload files', exact: true })).toHaveCount(0);
});

test('a hidden conversation does not render for compact-panel switches or typing', async ({ page }) => {
  test.skip(Boolean(process.env.CAIRNLING_TEST_PRODUCTION), 'React disables Profiler callbacks in production builds.');
  await page.getByRole('button', { name: 'Invoke Pet shortcut', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Conversation draft', exact: true })).toBeVisible();
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  const bell = page.getByRole('button', { name: 'Notifications', exact: true });
  await newChat.click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  await expect(input).toBeFocused();
  const before = await page.getByTestId('conversation-commits').textContent();
  expect(Number(before)).toBeGreaterThan(0);
  await input.pressSequentially('Hello');
  await bell.click();
  await newChat.click();
  await input.pressSequentially(' again');
  await expect(page.getByTestId('conversation-commits')).toHaveText(before!);
  await expect(input).toHaveValue('Hello again');
});

test('the same conversation content survives switching Pet panels and hiding the mascot', async ({ page }) => {
  await page.getByRole('button', { name: 'Invoke Pet shortcut' }).click();
  const draft = page.getByRole('textbox', { name: 'Conversation draft' });
  await expect(draft).toBeVisible();
  await draft.fill('Keep this unsent draft');
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(draft).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Notifications' })).toBeVisible();
  await page.locator('.cairnling-pet').click();
  await expect(page.getByRole('dialog', { name: 'Notifications' })).toBeVisible();
  await page.getByRole('button', { name: 'Invoke Pet shortcut' }).click();
  await expect(draft).toHaveValue('Keep this unsent draft');
  await expect(draft).toBeVisible();
  await page.getByRole('button', { name: 'Toggle mascot' }).click();
  await expect(page.locator('.cairnling-pet')).toBeHidden();
  await expect(draft).toBeVisible();
  await expect(draft).toHaveValue('Keep this unsent draft');
});

test('new chat opens only compact input; submit hands its text to the Pet panel', async ({ page }) => {
  const toolbar = page.getByRole('group', { name: 'Pet actions' });
  await expect(toolbar).toBeHidden();
  await page.locator('.cairnling-pet').hover();
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'New chat' }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…' });
  await expect(input).toBeFocused();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await input.fill('Can you help with this?');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await toolbar.getByRole('button', { name: 'New chat' }).click();
  await expect(input).toHaveValue('Can you help with this?');
  expect((await new AxeBuilder({ page }).include('.cairnling-stage').analyze()).violations).toEqual([]);
  await input.press('Enter');
  await expect(page.getByTestId('submitted-text')).toHaveText('Can you help with this?');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('1');
  await expect(input).toHaveCount(0);
});

test('new-chat input keeps the actions toolbar above it and preserves its draft when switching panels', async ({ page }) => {
  await page.locator('.cairnling-pet').hover();
  const toolbar = page.getByRole('group', { name: 'Pet actions' });
  const newChat = toolbar.getByRole('button', { name: 'New chat', exact: true });
  const bell = toolbar.getByRole('button', { name: 'Notifications', exact: true });
  await newChat.click();
  const input = page.getByRole('textbox', { name: 'Ask anything…' });
  await expect(input).toBeFocused();
  await expect(toolbar).toBeVisible();
  await expect(bell).toHaveAttribute('aria-expanded', 'false');
  await input.fill('Keep this question while I check my tasks');
  await page.locator('input[type="file"]').setInputFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('Pet draft context') });
  const actionsBounds = await toolbar.boundingBox();
  const inputBounds = await input.boundingBox();
  expect(actionsBounds!.y + actionsBounds!.height).toBeLessThan(inputBounds!.y);
  await bell.click();
  await expect(page.getByRole('dialog', { name: 'Notifications' })).toBeVisible();
  await expect(bell).toHaveAttribute('aria-expanded', 'true');
  await newChat.click();
  await expect(input).toHaveValue('Keep this question while I check my tasks');
  await expect(page.getByText('context.txt', { exact: true })).toBeVisible();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await page.screenshot({ path: test.info().outputPath('pet-persistent-toolbar.png'), clip: { x: 0, y: 0, width: 520, height: 376 } });
});

test('the toolbar and multiline composer fit the compact window with attachments and a send error', async ({ page }) => {
  await page.getByRole('button', { name: 'Toggle submit failure' }).click();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…' });
  await input.fill('Review these files\nKeep the draft\nCheck the context\nLine four\nLine five');
  await page.locator('input[type="file"]').setInputFiles(Array.from({ length: 6 }, (_, i) => ({
    name: `context-for-review-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('Pet test'),
  })));
  await input.press('Enter');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Pet actions' })).toBeVisible();
  const bounds = await page.locator('.cairnling-quick-form').boundingBox();
  const host = await page.getByTestId('cairnling-stage').boundingBox();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(host!.y + host!.height);
  await expect(page.getByRole('button', { name: 'Send and open in Pet', exact: true })).toBeEnabled();
});

test('bell shows only task and workspace rows without section counts, and opens the selected task', async ({ page }) => {
  await page.getByRole('button', { name: 'Set unread to 123' }).click();
  const bell = page.getByRole('button', { name: '123 tasks need attention' });
  await expect(bell).toBeVisible();
  await expect(bell).toHaveText('99+');
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  await expect(panel.getByRole('heading', { name: 'Waiting for input', exact: true })).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Unread tasks', exact: true })).toBeVisible();
  await expect(panel.getByText('Runtime hardening', { exact: true })).toBeVisible();
  await expect(panel.getByText('No project', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: /Verify the runtime/ })).toHaveText(/^Verify the runtime\s*Runtime hardening$/);
  await expect(panel.getByRole('button', { name: /Ship the tray update/ })).toHaveText(/^Ship the tray update\s*No project$/);
  await expect(panel.locator('time')).toHaveCount(0);
  await expect(page.getByTestId('native-menu')).toHaveText('null');
  expect((await new AxeBuilder({ page }).include('.cairnling-stage').analyze()).violations).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('pet-notifications.png'), clip: { x: 0, y: 0, width: 420, height: 520 } });
  await panel.getByRole('button', { name: /Verify the runtime/ }).click();
  await expect(page.getByTestId('opened-task')).toHaveText('input');
});

test('compact input stages attachments and exposes the standard screenshot picker before opening a chat', async ({ page }) => {
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await page.getByRole('button', { name: 'Add attachments' }).click();
  await expect(page.getByRole('menuitem', { name: 'Upload files' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('input[type="file"]').setInputFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('Pet attachment regression') });
  await expect(page.getByText('context.txt', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Capture an app window', exact: true })).toBeVisible();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await page.getByRole('button', { name: 'Send and open in Pet', exact: true }).click();
  await expect(page.getByTestId('submitted-files')).toHaveText('context.txt');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('1');
});

test('the shared screenshot picker stages its capture in compact input without creating a chat', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).petPickerOpens = 0;
    (window as any).electronAPI = {
      windowKind: 'pet',
      // A stale bridge must not divert Pet away from the shared window picker.
      appShotOpenNativePicker: async () => { throw new Error('Native screenshot selection is deferred'); },
      appShotOpenPicker: async () => {
        (window as any).petPickerOpens++;
        return { status: 'sources', sources: [{ id: 'window:1', title: 'Test window', previewDataUrl: null, appIconDataUrl: null }] };
      },
      appShotCaptureSource: async () => ({ status: 'captured', capture: { bytes: new Uint8Array([137, 80, 78, 71]), fileName: 'test-window.png', width: 1, height: 1 } }),
    };
  });
  await page.reload();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await page.getByRole('button', { name: 'Capture an app window', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Capture an app window', exact: true });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: /Test window/ }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByText('test-window.png', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(picker).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).petPickerOpens)).toBe(1);
  await expect(page.getByText('test-window.png', { exact: true })).toBeVisible();
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await page.getByRole('button', { name: 'Send and open in Pet', exact: true }).click();
  await expect(page.getByTestId('submitted-files')).toHaveText('test-window.png');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('1');
});

test('the shared Pet picker keeps an unsent draft while task activity rerenders', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).petPickerOpens = 0;
    (window as any).electronAPI = {
      windowKind: 'pet',
      appShotOpenPicker: async () => {
        (window as any).petPickerOpens++;
        return { status: 'sources', sources: [{ id: 'window:2', title: 'Shared picker window', previewDataUrl: null, appIconDataUrl: null }] };
      },
      appShotCaptureSource: () => {
        return new Promise((resolve) => { (window as any).completePetCapture = () => resolve({ status: 'captured', capture: {
          bytes: new Uint8Array([137, 80, 78, 71]), fileName: 'selected-window.png', width: 640, height: 480,
        } }); });
      },
    };
  });
  await page.reload();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  await input.fill('Explain the selected window');
  await page.getByRole('button', { name: 'Capture an app window', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Capture an app window', exact: true });
  await picker.getByRole('button', { name: /Shared picker window/ }).click();
  await page.getByRole('button', { name: 'Start Pet task', exact: true, includeHidden: true }).dispatchEvent('click');
  await expect(page.locator('.cairnling-actor')).toHaveAttribute('data-motion', 'working');
  expect(await page.evaluate(() => (window as any).petPickerOpens)).toBe(1);
  await page.evaluate(() => (window as any).completePetCapture());
  await expect(page.getByText('selected-window.png', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Capture an app window', exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('Explain the selected window');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
});

test('dismissing the shared Pet picker ignores a late capture and keeps its draft', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).electronAPI = {
      windowKind: 'pet',
      appShotOpenPicker: async () => ({ status: 'sources', sources: [{ id: 'window:3', title: 'Late picker window', previewDataUrl: null, appIconDataUrl: null }] }),
      appShotCaptureSource: () => {
        return new Promise((resolve) => { (window as any).completePetCapture = () => resolve({ status: 'captured', capture: {
          bytes: new Uint8Array([137, 80, 78, 71]), fileName: 'cancelled-window.png', width: 640, height: 480,
        } }); });
      },
    };
  });
  await page.reload();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…', exact: true });
  await input.fill('Keep this question');
  await page.getByRole('button', { name: 'Capture an app window', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Capture an app window', exact: true });
  await picker.getByRole('button', { name: /Late picker window/ }).click();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await page.evaluate(() => (window as any).completePetCapture());
  await expect(page.getByText('cancelled-window.png', { exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('Keep this question');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
});

test('too many attachments show a limit error without discarding the accepted draft', async ({ page }) => {
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await page.getByRole('textbox').fill('Keep my context');
  const file = { name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('Pet test') };
  await page.locator('input[type="file"]').setInputFiles(file);
  await page.locator('input[type="file"]').setInputFiles(Array.from({ length: 10 }, (_, i) => ({ ...file, name: `extra-${i}.txt` })));
  await expect(page.getByRole('alert')).toContainText('20 MB');
  await expect(page.getByText('context.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('extra-0.txt', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveValue('Keep my context');
});

test('failed compact handoff keeps the draft and allows an explicit retry', async ({ page }) => {
  await page.getByRole('button', { name: 'Toggle submit failure' }).click();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox');
  await input.fill('Keep my question');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Your draft is kept');
  await expect(input).toHaveValue('Keep my question');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('0');
  await page.getByRole('button', { name: 'Toggle submit failure' }).click();
  await input.press('Enter');
  await expect(page.getByTestId('ghost-invocations')).toHaveText('1');
});

test('a cancelled prompt handoff cannot reopen the dismissed input', async ({ page }) => {
  await page.getByRole('button', { name: 'Delay submit', exact: true }).click();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Ask anything…' });
  await input.fill('Keep this cancelled draft');
  await input.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Conversation draft' })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss pending chat', exact: true }).click();
  await expect(input).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Conversation draft' })).toBeHidden();
  await page.locator('.cairnling-pet').hover();
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(input).toHaveValue('Keep this cancelled draft');
});

test('notifications empty state and Escape are keyboard accessible', async ({ page }) => {
  await page.locator('.cairnling-pet').focus();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page.getByText('You’re all caught up.')).toBeVisible();
  await expect(page.getByText('No tasks need your input.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Waiting for input', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Unread tasks', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close notifications' }).press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.cairnling-pet')).toBeFocused();
});
