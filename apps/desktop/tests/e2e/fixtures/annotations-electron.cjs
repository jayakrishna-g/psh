const assert = require('node:assert/strict');
const { join } = require('node:path');
const { writeFile } = require('node:fs/promises');
const { app, BrowserWindow, session } = require('electron');

const root = process.argv[2];
app.setName('Zod Annotations E2E');
app.setPath('userData', join(root, 'electron-profile'));
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.disableHardwareAcceleration();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app
  .whenReady()
  .then(async () => {
    // This harness cannot contact accounts, hosted services, or local runtimes.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      callback({
        cancel: !['file:', 'data:', 'devtools:'].includes(
          new URL(details.url).protocol,
        ),
      });
    });
    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 720,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const consoleErrors = [];
    const baselineEditorMountWarnings = [];
    win.webContents.on('console-message', ({ level, message }) => {
      if (level !== 'error') return;
      // Mounting a nonempty production composer exposes a React flushSync
      // warning under EditorChrome, also observed before the tray fix. Keep
      // this specific development warning visible in the result, while all
      // other console errors still fail.
      if (
        message.startsWith('Warning: flushSync was called from inside a lifecycle method.')
        && message.includes('at EditorChrome')
      ) {
        baselineEditorMountWarnings.push(message);
      } else {
        consoleErrors.push(message);
      }
    });
    win.webContents.debugger.attach('1.3');
    // Chromium's mouse protocol names the pointer type outright. Pierre
    // ignores non-mouse hover events, and Electron 33's sendInputEvent sent an
    // empty pointerType (44 sends "mouse"); presses and drags use it below too.
    const moveMouse = (point) =>
      win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        button: 'none',
        pointerType: 'mouse',
        ...point,
      });
    const read = async (source) => {
      try { return await win.webContents.executeJavaScript(source, true); }
      catch (error) {
        console.error('Renderer expression:', source, 'Renderer errors:', consoleErrors);
        throw error;
      }
    };
    const waitFor = async (source, message) => {
      const deadline = Date.now() + 5000;
      while (!(await read(source))) {
        if (Date.now() > deadline)
          throw new Error(
            `${message}; console=${JSON.stringify(consoleErrors)}; state=${JSON.stringify(await read('window.annotationHarness?.state()'))}`,
          );
        await delay(20);
      }
    };
    const textarea =
      'document.querySelector("[data-annotation-composer] textarea")';
    const button = (label) =>
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    const highlights = `Array.from(CSS.highlights.get('zod-annotation') || [], range => range.toString())`;
    const key = (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    };
    const assertCompactEditor = async () => {
      const layout = await read(`(() => {
        const input = ${textarea};
        const group = input.closest('[data-slot="input-group"]');
        if (!group) return null;
        const frame = group.getBoundingClientRect();
        const field = input.getBoundingClientRect();
        const inputStyle = getComputedStyle(input);
        const popover = group.closest('[data-slot="popover-content"]');
        const actions = [...group.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        return {
          textareaHeight: field.height,
          inputOutline: inputStyle.outline,
          innerOutlineVisible: inputStyle.outlineStyle !== 'none' && parseFloat(inputStyle.outlineWidth) > 0
            && inputStyle.outlineColor !== 'rgba(0, 0, 0, 0)',
          innerBorderWidth: inputStyle.borderWidth,
          height: frame.height,
          short: input.value.length < 40 && !input.value.includes('\\n'),
          singleFrame: !popover || (getComputedStyle(group).borderTopWidth === '0px'
            && getComputedStyle(popover).paddingTop === '0px'),
          actionCount: actions.length,
          compactActions: actions.every(rect => rect.width <= 24 && rect.height <= 24),
          // Edges that meet can differ in the sixth decimal (fractional layout).
          actionsInside: actions.every(rect => rect.left >= frame.left - 0.01 && rect.right <= frame.right + 0.01
            && rect.top >= field.bottom - 0.01 && rect.bottom <= frame.bottom + 0.01),
          scrollable: input.scrollHeight > input.clientHeight,
        };
      })()`);
      assert.ok(layout, 'The comment textarea and actions must share one input frame');
      assert.ok(layout.textareaHeight <= 96 && layout.height <= 132, JSON.stringify(layout));
      if (layout.short) assert.ok(layout.textareaHeight <= 40 && layout.height <= 74, JSON.stringify(layout));
      assert.equal(layout.singleFrame, true, 'The editor must not nest two visible frames');
      assert.equal(layout.innerOutlineVisible, false, `The textarea must not draw an inner focus outline: ${JSON.stringify(layout)}`);
      assert.equal(layout.innerBorderWidth, '0px', 'The textarea must not draw an inner border');
      assert.equal(layout.compactActions, true, 'Comment actions must use compact icon buttons');
      assert.equal(layout.actionCount, 2, 'Both comment actions must remain available');
      assert.equal(layout.actionsInside, true, 'Actions must stay inside the border without overlapping text');
      return layout;
    };
    const select = async (id) => {
      await read(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      el.scrollIntoView({ block: 'center' });
      const range = document.createRange(); range.selectNodeContents(el);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      const rect = range.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.right - 2, clientY: rect.top + 5 }));
    })()`);
      await waitFor(
        'Boolean(document.querySelector("[data-selection-annotation-action]"))',
        'Comment pill must appear beside the selection',
      );
      const size = await read(
        `(() => { const r = document.querySelector('[data-selection-annotation-action]').getBoundingClientRect(); return { width: r.width, height: r.height }; })()`,
      );
      assert.ok(
        size.width < 140 && size.height < 36,
        `Comment pill must be compact: ${JSON.stringify(size)}`,
      );
      await read(
        'document.querySelector("[data-selection-annotation-action]").click()',
      );
      await waitFor(`Boolean(${textarea})`, 'Comment editor must open');
      await waitFor(`document.activeElement === ${textarea}`, 'The compact editor must focus its textarea');
      await assertCompactEditor();
    };
    const typeComment = async (text) => {
      await read(`${textarea}.focus(); ${textarea}.select()`);
      await win.webContents.insertText(text);
      // Reproduce the native keyup that formerly bubbled through the portal and
      // dismissed the selection editor as soon as the user started typing.
      key('a');
      await waitFor(
        `Boolean(${textarea})`,
        'Typing must not dismiss the comment editor',
      );
      assert.equal(await read(`${textarea}.value`), text);
      const layout = await assertCompactEditor();
      if (text.length > 500) assert.equal(layout.scrollable, true, 'Long comments must scroll instead of enlarging the editor');
    };
    const submit = async (label, expectedCount) => {
      await read(`${button(label)}.click()`);
      await waitFor(
        `!${textarea} && window.annotationHarness.state().refs.length === ${expectedCount}`,
        'Comment must be staged into the composer',
      );
    };
    const hover = async (id) => {
      const point = await read(
        `(() => {
          const el = document.getElementById(${JSON.stringify(id)});
          el.scrollIntoView({ block: 'center' });
          const range = document.createRange(); range.selectNodeContents(el);
          const r = range.getBoundingClientRect();
          return { x: Math.round(r.left + 10), y: Math.round(r.top + r.height / 2) };
        })()`,
      );
      // A move that lands before a just-edited highlight is registered finds
      // nothing, and a pointer at rest sends no more; nudge it like a hand would.
      const preview = 'Boolean(document.querySelector("[data-annotation-comment-preview]"))';
      const deadline = Date.now() + 5000;
      for (let nudge = 0; !(await read(preview)); nudge += 1) {
        if (Date.now() > deadline) await waitFor(preview, 'Hover must show the saved comment');
        await moveMouse({ x: point.x + (nudge % 2), y: point.y });
        await delay(50);
      }
    };
    try {
      await win.loadFile(join(root, 'index.html'));
      await waitFor(
        'Boolean(window.annotationHarness && document.querySelector("[contenteditable=true]"))',
        'Production composer must mount',
      );
      await read(`void (window.annotationTestQuery = (selector, root = document) => {
      const matches = Array.from(root.querySelectorAll(selector));
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) matches.push(...window.annotationTestQuery(selector, element.shadowRoot));
      }
      return matches;
    })`);
      await read(`document.addEventListener('pointermove', event => {
      window.annotationPointer = { x: event.clientX, y: event.clientY, type: event.pointerType,
        path: event.composedPath().slice(0, 5).map(el => el.outerHTML?.slice(0, 250) || el.nodeName) };
    }, true)`);
      await select('first-selection');
      assert.equal(
        await read(
          `document.querySelector('[data-annotation-composer]').textContent.includes('The first selected passage.')`,
        ),
        false,
        'The comment editor must not repeat the selected text',
      );
      assert.equal(await read(`${button('Add comment')}.disabled`), true);
      if (process.env.ZOD_ANNOTATION_COMPOSER_SCREENSHOT) {
        await read("window.annotationHarness.setTheme('dark')");
        await read('Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))');
        const crop = await read(`(() => {
          const rect = ${textarea}.closest('[data-floating]').getBoundingClientRect();
          return { x: Math.floor(rect.x) - 8, y: Math.floor(rect.y) - 8, width: Math.ceil(rect.width) + 16, height: Math.ceil(rect.height) + 16 };
        })()`);
        const darkBackground = await read(`getComputedStyle(${textarea}.closest('[data-slot="popover-content"]')).backgroundColor`);
        await writeFile(process.env.ZOD_ANNOTATION_COMPOSER_SCREENSHOT, (await win.webContents.capturePage(crop)).toPNG());
        await read("window.annotationHarness.setTheme('light')");
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        await assertCompactEditor();
        assert.notEqual(
          await read(`getComputedStyle(${textarea}.closest('[data-slot="popover-content"]')).backgroundColor`),
          darkBackground,
          'The light theme must change the comment editor surface',
        );
        await writeFile(process.env.ZOD_ANNOTATION_COMPOSER_SCREENSHOT.replace(/\.png$/, '-light.png'), (await win.webContents.capturePage(crop)).toPNG());
        await read("window.annotationHarness.setTheme('dark')");
      }
      await read(`${button('Cancel')}.click()`);
      await waitFor(`!${textarea}`, 'Cancel must dismiss the compact editor');
      assert.equal(await read('window.annotationHarness.state().refs.length'), 0);
      await select('first-selection');
      await typeComment('First comment');
      key('Enter');
      await waitFor(
        `!${textarea} && window.annotationHarness.state().refs.length === 1`,
        'Enter must submit the comment',
      );
      await waitFor(
        `${highlights}.length === 1`,
        'First highlight must appear',
      );
      await select('first-selection');
      await typeComment('First comment');
      await submit('Add comment', 1);
      assert.equal(
        await read(`${highlights}.length`),
        1,
        'Idempotent staging must not duplicate the highlight',
      );
      await select('second-selection');
      await typeComment(`Second comment\n${'Keep this detailed instruction visible. '.repeat(100)}\n<em>literal markup</em>`);
      await submit('Add comment', 2);
      await waitFor(
        `${highlights}.length === 2`,
        'Both annotations must remain highlighted',
      );
      const firstId = await read(
        'window.annotationHarness.state().refs[0].ref.refId',
      );
      await read(
        `document.querySelector('[data-remove-ref="${firstId}"]').click()`,
      );
      await waitFor(
        `${highlights}.length === 1`,
        'Removing a chip must clear only that highlight',
      );
      assert.deepEqual(await read(highlights), [
        'The second selected passage.',
      ]);
      await read('document.querySelector("[contenteditable=true]").focus()');
      key('Z', [process.platform === 'darwin' ? 'meta' : 'control']);
      await waitFor(
        `${highlights}.length === 2`,
        'Undo must restore the removed highlight',
      );
      await hover('first-selection');
      assert.match(
        await read(
          'document.querySelector("[data-annotation-comment-preview]").textContent',
        ),
        /First comment/,
      );
      await read(`${button('Edit')}.click()`);
      await waitFor(
        `Boolean(${textarea})`,
        'Edit must open the current comment',
      );
      assert.equal(await read(`${textarea}.value`), 'First comment');
      await typeComment('Updated comment');
      await submit('Save', 2);
      await waitFor(
        `${highlights}.length === 2`,
        'Editing must not duplicate the highlight',
      );
      await read('document.querySelector("[contenteditable=true]").focus()');
      key('Z', [process.platform === 'darwin' ? 'meta' : 'control']);
      await waitFor(
        'window.annotationHarness.state().refs[0].ref.annotation.comment === "First comment"',
        'Undo must restore the original comment reference',
      );
      assert.equal(
        await read(`${highlights}.length`),
        2,
        'Undo must restore the original highlight',
      );
      key('Z', [process.platform === 'darwin' ? 'meta' : 'control', 'shift']);
      await waitFor(
        'window.annotationHarness.state().refs[0].ref.annotation.comment === "Updated comment"',
        'Redo must restore the edited comment',
      );
      await hover('first-selection');
      assert.match(
        await read(
          'document.querySelector("[data-annotation-comment-preview]").textContent',
        ),
        /Updated comment/,
      );
      await read(`${button('Edit')}.click()`);
      await waitFor(`Boolean(${textarea})`, 'Unchanged edit must open');
      await submit('Save', 2);
      await hover('first-selection');
      await read(`${button('Edit')}.click()`);
      await waitFor(`Boolean(${textarea})`, 'Failure test editor must open');
      await typeComment('Retry this comment');
      await read('window.annotationHarness.rejectNextStage()');
      await read(`${button('Save')}.click()`);
      await waitFor(
        // The button reads "Saving…" until the staging attempt settles.
        `Boolean(${textarea}) && ${button('Save')}?.disabled === false`,
        'Staging failure must keep the editor usable',
      );
      assert.equal(await read(`${textarea}.value`), 'Retry this comment');
      assert.equal(
        await read(
          'window.annotationHarness.state().refs[0].ref.annotation.comment',
        ),
        'Updated comment',
      );
      await submit('Save', 2);
      await hover('first-selection');
      assert.match(
        await read(
          'document.querySelector("[data-annotation-comment-preview]").textContent',
        ),
        /Retry this comment/,
      );
      if (process.env.ZOD_ANNOTATION_SCREENSHOT) {
        await read(
          'Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))',
        );
        await writeFile(
          process.env.ZOD_ANNOTATION_SCREENSHOT,
          (await win.webContents.capturePage()).toPNG(),
        );
      }

      const source = 'document.getElementById("source-view")';
      const sourceLine = `${source}.querySelector('.monaco-editor .view-line')`;
      const sourceMarker = `${source}.querySelector('[data-annotation-highlight-marker]')`;
      await waitFor(
        `Boolean(${sourceLine})`,
        'Production source-file lines must render',
      );
      const linePoint = await read(`(() => {
      const line = ${sourceLine}; line.scrollIntoView({ block: 'center' });
      const rect = line.getBoundingClientRect();
      return { x: Math.round(rect.left + 12), y: Math.round(rect.top + rect.height / 2) };
    })()`);
      await moveMouse(linePoint);
      const addLineComment = `window.annotationTestQuery('[data-file-line-comment]', ${source})[0]`;
      await waitFor(
        `Boolean(${addLineComment}) && ${addLineComment}.getBoundingClientRect().width > 0`,
        'Hovering source code must expose the annotation button',
      );
      await read(`${addLineComment}.click()`);
      await waitFor(
        'Boolean(document.querySelector("[data-annotation-composer=inline] textarea"))',
        'Source annotation button must open the inline editor',
      );
      await waitFor(`document.activeElement === ${textarea}`, 'The inline comment editor must focus its textarea');
      await read('Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))');
      assert.match(
        await read(`getComputedStyle(${textarea}.closest('[data-slot="input-group"]')).boxShadow`),
        /0px 0px 0px 1px/,
        'The outer comment frame must retain a visible focus ring in Monaco',
      );
      if (process.env.ZOD_ANNOTATION_COMPOSER_SCREENSHOT) {
        const crop = await read(`(() => {
          const rect = ${textarea}.closest('[data-code-annotation-zone]').getBoundingClientRect();
          return { x: Math.floor(rect.x) - 4, y: Math.floor(rect.y) - 4, width: Math.ceil(rect.width) + 8, height: Math.ceil(rect.height) + 8 };
        })()`);
        await writeFile(process.env.ZOD_ANNOTATION_COMPOSER_SCREENSHOT.replace(/\.png$/, '-monaco.png'), (await win.webContents.capturePage(crop)).toPNG());
      }
      await assertCompactEditor();
      assert.equal(
        await read(
          `document.querySelector('[data-annotation-composer=inline]').textContent.includes('const answer = 42;')`,
        ),
        false,
        'Inline editor must not repeat source text',
      );
      await typeComment('Use a named constant here');
      await submit('Add comment', 3);
      await waitFor(
        `Boolean(${sourceMarker})`,
        'Saved source annotation must have a marker',
      );
      const markerPoint = await read(`(() => {
      const rect = ${sourceMarker}.getBoundingClientRect();
      return { x: Math.round(rect.left + 10), y: Math.round(rect.top + rect.height / 2) };
    })()`);
      await moveMouse(markerPoint);
      await waitFor(
        'Boolean(document.querySelector("[data-annotation-comment-preview]"))',
        'Hovering the source annotation must show the comment',
      );
      assert.match(
        await read(
          'document.querySelector("[data-annotation-comment-preview]").textContent',
        ),
        /Use a named constant here/,
      );
      if (process.env.ZOD_ANNOTATION_SCREENSHOT) {
        await read(
          'Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))',
        );
        await writeFile(
          process.env.ZOD_ANNOTATION_SCREENSHOT.replace(/\.png$/, '-file.png'),
          (await win.webContents.capturePage()).toPNG(),
        );
      }
      await read(`${button('Edit')}.click()`);
      await waitFor(`Boolean(${textarea})`, 'Source comment must be editable');
      assert.equal(
        await read(`${textarea}.value`),
        'Use a named constant here',
      );
      await typeComment('Updated file comment');
      await submit('Save', 3);
      await waitFor(
        `Boolean(${sourceMarker})`,
        'Editing must preserve the source marker',
      );
      assert.equal(
        await read(
          `${source}.querySelectorAll('[data-annotation-highlight-marker]').length`,
        ),
        1,
      );
      const fileRefId = await read(
        'window.annotationHarness.state().refs.find(r => r.ref.annotation.target.kind === "file").ref.refId',
      );
      await read(
        `document.querySelector('[data-remove-ref="${fileRefId}"]').click()`,
      );
      await waitFor(
        `!${sourceMarker}`,
        'Removing the file annotation must clear its source marker',
      );
      // Monaco paints decorations on a later frame than the React marker.
      await waitFor(
        `${source}.querySelectorAll('.zod-file-annotation-line').length === 0`,
        'Removing the file annotation must clear its line highlight',
      );
      const diff = 'document.getElementById("diff-view")';
      const diffLine = (line) =>
        `window.annotationTestQuery('[data-additions] [data-column-number="${line}"]', ${diff})[0]`;
      await waitFor(
        `Boolean(${diffLine(2)})`,
        'Production Git diff must render both sides',
      );
      let diffPoints = await read(`(() => {
        ${diffLine(1)}.scrollIntoView({ block: 'center' });
        return [${diffLine(1)}, ${diffLine(2)}].map(el => {
          const r = el.querySelector('[data-line-number-content]').getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        });
      })()`);
      await moveMouse(diffPoints[0]);
      await waitFor(
        `Boolean(window.annotationTestQuery('button[aria-label="Add comment on this line"]', ${diff})[0])`,
        'Hovering a diff line must expose its annotation button',
      );
      const gutterLayout = await read(`(() => {
        const line = ${diffLine(1)};
        const number = line.querySelector('[data-line-number-content]').getBoundingClientRect();
        const actions = line.querySelector('[data-gutter-utility-slot]').getBoundingClientRect();
        return { numberLeft: number.left, actionsRight: actions.right };
      })()`);
      assert.ok(
        gutterLayout.actionsRight + 2 <= gutterLayout.numberLeft,
        `Diff hover actions must not cover the line number: ${JSON.stringify(gutterLayout)}`,
      );
      if (process.env.ZOD_ANNOTATION_GUTTER_SCREENSHOT) {
        await writeFile(process.env.ZOD_ANNOTATION_GUTTER_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      }
      const commentButtonPoint = await read(`(() => {
        const rect = window.annotationTestQuery('button[aria-label="Add comment on this line"]', ${diff})[0].getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: rect.width, height: rect.height };
      })()`);
      assert.ok(commentButtonPoint.width > 0 && commentButtonPoint.height > 0, JSON.stringify(commentButtonPoint));
      await moveMouse(commentButtonPoint);
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse', ...commentButtonPoint });
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, pointerType: 'mouse', ...commentButtonPoint });
      await waitFor('Boolean(document.querySelector("[data-annotation-composer=inline] textarea"))', 'The diff hover button must open an inline comment');
      await read('document.querySelector("[data-annotation-composer=inline] button[aria-label=Cancel]").click()');
      await waitFor('!document.querySelector("[data-annotation-composer=inline] textarea")', 'Cancelling the one-line comment must close it');
      await waitFor(
        'Boolean(Array.from(document.querySelectorAll("[data-git-diff-footer] button")).find(button => button.textContent.trim() === "Annotate file"))',
        'Active diff must show its annotate footer action',
      );
      assert.deepEqual(
        await read('Array.from(document.querySelectorAll("[data-git-diff-footer] button")).map(button => button.textContent.trim())'),
        ['Stage', 'Revert', 'Annotate file'],
        'The active unstaged file must expose whole-file actions in its footer',
      );
      await read('Array.from(document.querySelectorAll("[data-git-diff-footer] button")).find(button => button.textContent.trim() === "Annotate file").click()');
      await waitFor('Boolean(document.querySelector("[data-annotation-composer=popover] textarea"))', 'Annotate file must open a comment composer');
      await typeComment('Review this file as a whole');
      await submit('Add comment', 3);
      const wholeFileReference = await read('window.annotationHarness.state().refs.find(r => r.ref.annotation.comment === "Review this file as a whole").ref');
      assert.deepEqual(wholeFileReference.annotation.target, {
        kind: 'file',
        path: 'answer.ts',
        revision: 'sha256:' + require('node:crypto').createHash('sha256').update('const one = 1;\nconst two = 3;\n').digest('hex'),
      });
      assert.equal(wholeFileReference.annotation.quotePreview, 'const one = 1;\nconst two = 3;\n');
      await read(`document.querySelector('[data-remove-ref="${wholeFileReference.refId}"]').click()`);
      await waitFor('window.annotationHarness.state().refs.length === 2', 'Removing the whole-file comment must return the composer to its prior state');
      diffPoints = await read(`(() => [${diffLine(1)}, ${diffLine(2)}].map(el => {
        const r = el.querySelector('[data-line-number-content]').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }))()`);
      await moveMouse(diffPoints[0]);
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
        ...diffPoints[0],
      });
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        button: 'left',
        buttons: 1,
        pointerType: 'mouse',
        ...diffPoints[1],
      });
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        clickCount: 1,
        pointerType: 'mouse',
        ...diffPoints[1],
      });
      await waitFor(
        'Boolean(document.querySelector("[data-annotation-composer=inline] textarea"))',
        'Selecting diff lines must open the inline comment editor',
      );
      await typeComment('Check both changed lines');
      await submit('Add comment', 3);
      const diffReference = await read(
        'window.annotationHarness.state().refs.find(r => r.ref.annotation.target.kind === "diff")',
      );
      assert.equal(
        diffReference.ref.annotation.quotePreview,
        'const one = 1;\nconst two = 3;\n',
        'Diff snapshots must preserve exact selected source text',
      );
      assert.equal(diffReference.ref.annotation.target.side, 'additions');
      assert.equal(diffReference.ref.annotation.target.startLine, 1);
      assert.equal(diffReference.ref.annotation.target.endLine, 2);
      const diffMarker = `${diff}.querySelector('[data-annotation-highlight-marker]')`;
      await waitFor(
        `Boolean(${diffMarker})`,
        'Saved diff annotation must have a marker',
      );
      await read(
        `document.querySelector('[data-remove-ref="${diffReference.ref.refId}"]').click()`,
      );
      await waitFor(
        `!${diffMarker}`,
        'Removing a diff annotation must clear its marker',
      );
      assert.equal(
        await read(
          `window.annotationTestQuery('[data-selected-line]', ${diff}).length`,
        ),
        0,
        'Removing a diff annotation must clear its selected range',
      );
      await read('Array.from(document.querySelectorAll("[data-git-diff-footer] button")).find(button => button.textContent.trim() === "Stage").click()');
      await waitFor('window.annotationHarness.state().gitActions.length === 1', 'Stage footer action must reach Runtime');
      assert.deepEqual(await read('window.annotationHarness.state().gitActions[0]'), { operation: 'stage', body: { files: ['answer.ts'] } });
      await read('Array.from(document.querySelectorAll("[data-git-diff-footer] button")).find(button => button.textContent.trim() === "Revert").click()');
      await waitFor('Boolean(document.querySelector("[role=dialog]"))', 'Revert must request confirmation');
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(button => button.textContent.trim() === "Discard").click()');
      await waitFor('window.annotationHarness.state().gitActions.length === 2', 'Confirmed revert must reach Runtime');
      assert.deepEqual(await read('window.annotationHarness.state().gitActions[1]'), { operation: 'discard', body: { files: [{ path: 'answer.ts', status: 'M' }], area: 'unstaged' } });
      for (const view of ['plan', 'markdown']) {
        const paragraph = `document.querySelector('#${view}-view p')`;
        await waitFor(
          `Boolean(${paragraph}?.querySelector('strong'))`,
          `The production ${view} pane must render formatted Markdown`,
        );
        await read(`${paragraph}.id = '${view}-selection'`);
        await select(`${view}-selection`);
        await typeComment(`Check this ${view} passage`);
        await submit('Add comment', 3);
        const annotation = await read(
          `window.annotationHarness.state().refs.find(r => r.ref.annotation.comment === ${JSON.stringify(`Check this ${view} passage`)}).ref`,
        );
        if (view === 'plan') {
          assert.deepEqual(annotation.annotation.target, {
            kind: 'message',
            chatId: 'chat_test12345678',
            messageId: 'plan_persisted12345678',
            role: 'plan',
            selectionStart: 0,
            selectionEnd: 'Plan verification step.'.length,
          });
          assert.equal(
            annotation.annotation.quotePreview,
            'Plan verification step.',
          );
        } else {
          assert.deepEqual(annotation.annotation.target, {
            kind: 'file',
            path: 'instructions.md',
            revision:
              'sha256:' +
              require('node:crypto')
                .createHash('sha256')
                .update(
                  '# File instructions\n\nReview the **rendered Markdown** passage.\n',
                )
                .digest('hex'),
          });
          assert.equal(
            annotation.annotation.quotePreview,
            'Review the rendered Markdown passage.',
          );
        }
        await waitFor(
          `${highlights}.length === 3`,
          `The ${view} selection must be highlighted alongside the existing comments`,
        );
        await hover(`${view}-selection`);
        assert.match(
          await read(
            'document.querySelector("[data-annotation-comment-preview]").textContent',
          ),
          new RegExp(`Check this ${view} passage`),
        );
        if (process.env.ZOD_ANNOTATION_SCREENSHOT) {
          await read(
            'Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))',
          );
          await writeFile(
            process.env.ZOD_ANNOTATION_SCREENSHOT.replace(
              /\.png$/,
              `-${view}.png`,
            ),
            (await win.webContents.capturePage()).toPNG(),
          );
        }
        await read(`${button('Edit')}.click()`);
        await waitFor(
          `Boolean(${textarea})`,
          `The ${view} comment must be editable`,
        );
        await typeComment(`Updated ${view} comment`);
        await submit('Save', 3);
        const updated = await read(
          `window.annotationHarness.state().refs.find(r => r.ref.annotation.comment === ${JSON.stringify(`Updated ${view} comment`)}).ref`,
        );
        assert.deepEqual(
          updated.annotation.target,
          annotation.annotation.target,
          'Editing must retain the original annotation target',
        );
        await read(
          `document.querySelector('[data-remove-ref="${updated.refId}"]').click()`,
        );
        await waitFor(
          `${highlights}.length === 2`,
          `Removing the ${view} comment must remove only its own highlight`,
        );
        assert.equal(
          await read(
            `${highlights}.includes(${JSON.stringify(annotation.annotation.quotePreview)})`,
          ),
          false,
        );
      }
      // Exercise the complete production parent, not just ComposerEditor:
      // its controller reset used to erase the reference tray after the child
      // restored typed nodes from persisted Lexical JSON.
      for (let mount = 0; mount < 2; mount += 1) {
        await read('window.annotationHarness.mountRestoredComposer()');
        await waitFor(
          `document.querySelector('#restored-composer')?.dataset.restoreVersion === '${mount + 1}'`,
          'The complete production composer must remount with the saved draft',
        );
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        assert.equal(
          await read('document.querySelectorAll("#restored-composer [data-scratchpad-attachment-tray] [role=listitem]").length'),
          2,
          'Restored annotations must stay visible after composer mount effects',
        );
      }

      // Use the complete production composer to verify the chip's real hit
      // target, portal positioning, focus, and removal lifecycle together.
      const chipTriggers = `document.querySelectorAll('#restored-composer [data-annotation-chip-trigger]')`;
      const chipPreview = `document.querySelector('[data-annotation-chip-preview]')`;
      const clickElement = async (element) => {
        const point = await read(`(() => {
          const el = ${element};
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 3), y: Math.round(r.top + r.height / 2) };
        })()`);
        await moveMouse(point);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
            type, button: 'left', clickCount: 1, pointerType: 'mouse', ...point,
          });
        }
      };
      assert.equal(await read(`${chipTriggers}.length`), 2);
      await clickElement(`${chipTriggers}[0]`);
      await waitFor(`Boolean(${chipPreview})`, 'Clicking a composer annotation must show its comment');
      await read('var retainedComposerEditor = document.querySelector("#restored-composer [contenteditable=true]"); window.annotationHarness.setRestoredComposerVisible(false)');
      await waitFor('document.querySelector("#restored-composer").hidden', 'The real composer must be retained while its Space is hidden');
      assert.equal(await read(`${chipPreview}?.getBoundingClientRect().width ?? 0`), 0, 'The hidden composer must not leave its comment preview over another Space, even during exit animation');
      await read('window.annotationHarness.setRestoredComposerVisible(true)');
      await waitFor('!document.querySelector("#restored-composer").hidden', 'Returning reveals the retained composer');
      await waitFor(`!${chipPreview}`, 'Returning must not reopen a read-only comment preview');
      assert.equal(await read('retainedComposerEditor === document.querySelector("#restored-composer [contenteditable=true]")'), true, 'Switching Space preserves the actual editor instead of remounting it');
      assert.equal(await read(`${chipTriggers}.length`), 2, 'The retained draft keeps both staged annotations');
      await clickElement(`${chipTriggers}[0]`);
      await waitFor(`Boolean(${chipPreview})`, 'The retained attachment preview can be opened again');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read(`Promise.all(${chipPreview}.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})))`);
      assert.equal(await read(`${chipPreview}.textContent`), 'Retry this comment');
      assert.equal(await read(`${chipPreview}.classList.contains('ph-no-capture')`), true, 'The portal must retain composer privacy protection');
      assert.equal(await read(`${chipPreview}.dataset.side`), 'top');
      assert.equal(await read(`${chipPreview}.querySelector('textarea')`), null);
      const bounds = await read(`(() => {
        const popup = ${chipPreview}.getBoundingClientRect();
        const trigger = ${chipTriggers}[0].getBoundingClientRect();
        return { width: popup.width, height: popup.height, bottom: popup.bottom, anchorTop: trigger.top };
      })()`);
      assert.ok(bounds.width <= 300 && bounds.height < 100, JSON.stringify(bounds));
      assert.ok(bounds.bottom <= bounds.anchorTop, `The comment must appear above its chip: ${JSON.stringify(bounds)}`);
      if (process.env.ZOD_ANNOTATION_CHIP_SCREENSHOT) {
        await read('Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {})))');
        await writeFile(process.env.ZOD_ANNOTATION_CHIP_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      }
      key('Escape');
      await waitFor(`!${chipPreview}`, 'Escape must dismiss the comment');
      assert.equal(await read(`document.activeElement === ${chipTriggers}[0]`), true);
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r',
      });
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
      });
      await waitFor(`Boolean(${chipPreview})`, 'Keyboard activation must reopen the comment');
      await clickElement(`document.querySelector('#restored-composer [contenteditable=true]')`);
      await waitFor(`!${chipPreview}`, 'Clicking outside must dismiss the comment');
      await clickElement(`${chipTriggers}[0]`);
      await waitFor(`Boolean(${chipPreview})`, 'The first comment must reopen');
      await clickElement(`${chipTriggers}[1]`);
      await waitFor(
        `${chipPreview}?.textContent.startsWith('Second comment')`,
        'Another chip must show its own comment',
      );
      assert.equal(await read(`document.querySelectorAll('[data-annotation-chip-preview]').length`), 1);
      assert.equal(await read(`${chipPreview}.querySelector('em')`), null, 'Comments render as plain text');
      assert.ok(await read(`${chipPreview}.scrollHeight > ${chipPreview}.clientHeight`), 'Long comments must scroll');
      assert.ok(await read(`${chipPreview}.getBoundingClientRect().height <= 224`), 'Long comments must stay compact');
      await clickElement(`${chipTriggers}[1].closest('[data-slot=attachment]').querySelector('[data-slot=attachment-action]')`);
      await waitFor(`!${chipPreview} && ${chipTriggers}.length === 1`, 'Removing a chip must also remove its popup');

      const transitionsBeforeClear = await read(
        'window.annotationHarness.state().runtimePresence.length',
      );
      await read('window.annotationHarness.clearComposer()');
      await waitFor(
        `${highlights}.length === 0`,
        'Accepted-send clearing must not leave stale editable draft highlights',
      );
      assert.equal(
        await read('window.annotationHarness.state().runtimePresence.length'),
        transitionsBeforeClear,
        'Clearing draft visuals must not abandon committed references',
      );
      assert.deepEqual(
        await read('window.annotationHarness.state().errors'),
        [],
      );
      assert.deepEqual(consoleErrors, []);
      console.log(
        JSON.stringify({
          ok: true,
          baselineEditorMountWarnings: baselineEditorMountWarnings.length,
          checks: [
            'selection',
            'minimal-editor',
            'typing',
            'remove',
            'undo',
            'hover',
            'edit',
            'unchanged-edit',
            'failure-retry',
            'source-plus',
            'inline-comment',
            'source-remove',
            'diff-selection',
            'diff-snapshot',
            'diff-remove',
            'rendered-plan',
            'rendered-markdown-file',
            'formatted-selection-edit-remove',
            'accepted-send-cleanup',
            'complete-composer-draft-restoration',
            'composer-comment-popup',
            'comment-popup-keyboard-dismissal',
            'comment-popup-switch-remove',
            'comment-popup-bounded-plain-text',
          ],
        }),
      );
      win.destroy();
      app.exit(0);
    } catch (error) {
      console.error(error.stack || error);
      if (process.env.ZOD_ANNOTATION_SCREENSHOT) {
        await writeFile(
          process.env.ZOD_ANNOTATION_SCREENSHOT.replace(
            /\.png$/,
            '-failure.png',
          ),
          (await win.webContents.capturePage()).toPNG(),
        );
        console.error(
          JSON.stringify(
            await read(`(() => {
        const root = document.getElementById('source-view');
        return { pointer: window.annotationPointer, lines: window.annotationTestQuery?.('[data-line], [data-file-line-comment]', root).map(el => ({
          tag: el.outerHTML.slice(0, 400), rect: el.getBoundingClientRect().toJSON(),
        })) };
      })()`),
          ),
        );
      }
      win.destroy();
      app.exit(1);
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
