const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { app, BrowserWindow, session } = require("electron");

const root = process.argv[2];
const command = 'echo "=== live theme ==="; node --eval "() => 1 !== 2"';
app.setName("Cairnly Terminal Typography Test");
app.setPath("userData", join(root, "profile"));
app.disableHardwareAcceleration();
app
  .whenReady()
  .then(async () => {
    let releaseFont = false;
    const pendingFonts = [];
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (!releaseFont && details.url.endsWith('/delayed-terminal-font.woff2')) {
        pendingFonts.push(callback);
        return;
      }
      callback({
        cancel: !["file:", "data:", "devtools:"].includes(
          new URL(details.url).protocol,
        ),
      });
    });
    const win = new BrowserWindow({
      show: false,
      width: 850,
      height: 640,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    const errors = [];
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === 'error') errors.push(message);
    });
    const read = (source) => win.webContents.executeJavaScript(source, true);
    const copy = async (id) => {
      await read(`document.querySelector('#${id} button[aria-label="Copy command and output"]').click()`);
      return read('window.copiedTerminalText');
    };
    const waitFor = async (source) => {
      const deadline = Date.now() + 5000;
      while (!(await read(source))) {
        assert.ok(
          Date.now() < deadline,
          `Renderer not ready: ${errors.join("\n")}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const selectOutput = async (id) => {
      await read(`document.querySelector('#${id} .xterm').scrollIntoView()`);
      const foreground = await read(`getComputedStyle(document.querySelector('#${id} .xterm-rows > div > span')).color`);
      await read(`(() => {
        const terminal = document.querySelector('#${id} .xterm');
        const row = terminal.querySelector('.xterm-rows > div');
        const rect = row.getBoundingClientRect();
        const start = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: rect.x + 2, clientY: rect.y + rect.height / 2 };
        terminal.querySelector('textarea').focus();
        terminal.querySelector('.xterm-screen').dispatchEvent(new MouseEvent('mousedown', { ...start, buttons: 1 }));
        document.dispatchEvent(new MouseEvent('mousemove', { ...start, buttons: 1, clientX: start.clientX + 70 }));
        document.dispatchEvent(new MouseEvent('mouseup', { ...start, buttons: 0, clientX: start.clientX + 70 }));
      })()`);
      await waitFor(`!!document.querySelector('#${id} .xterm-selection div')`);
      return foreground;
    };
    try {
      await win.loadFile(join(root, "index.html"));
      await read("Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => { window.copiedTerminalText = text; } })");
      await waitFor('!!document.querySelector("#foreground button")');
      assert.equal(
        await read('!!document.querySelector("#foreground pre")'),
        false,
        "Foreground commands remain collapsed until opened",
      );
      await read('document.querySelector("#foreground button").click()');
      await waitFor('!!document.querySelector("#foreground pre")');
      await read(`document.documentElement.style.setProperty('--font-mono', "'Delayed Terminal Mono', Arial")`);
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.ok(pendingFonts.length, 'The code font loads after the terminal components mount');
      releaseFont = true;
      for (const callback of pendingFonts) callback({ cancel: false });
      await read('document.fonts.ready');
      for (const id of ['foreground', 'background']) {
        await waitFor(`!!document.querySelector('#${id} [data-terminal-output] .xterm')`);
        assert.equal(await read(`document.querySelector('#${id} [data-terminal-command] code').textContent`),
          'echo "=== live theme ==="; node --eval "() => 1 !== 2"',
          `${id} keeps the command separate from output`);
        await waitFor(`document.querySelector('#${id} .xterm-accessibility-tree')?.textContent.includes('=== bold ===')`);
        assert.equal(await read(`document.querySelector('#${id} [data-terminal-output]').querySelectorAll('button').length`), 0,
          'Output has no separate copy control');
        assert.equal(await copy(id), command + '\n=== output ===\n() => 1 !== 2\n--flag\n=== bold ===',
          'The shared copy control includes the command and parsed output');
        await read(`document.querySelector('#${id} .xterm').scrollIntoView()`);
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        const widths = await read(`(() => {
          const output = document.querySelector('#${id} [data-terminal-output]');
          const text = [...output.querySelectorAll('.xterm-rows > div')].find(el => el.textContent === '=== output ===');
          if (!text) return null;
          const probe = document.createElement('span');
          const command = document.querySelector('#${id} [data-terminal-command] code');
          probe.style.fontFamily = getComputedStyle(command).fontFamily;
          probe.style.fontSize = getComputedStyle(command).fontSize;
          probe.style.fontVariantLigatures = getComputedStyle(command).fontVariantLigatures;
          probe.style.whiteSpace = 'pre';
          probe.textContent = text.textContent;
          document.body.appendChild(probe);
          const widths = { output: [...text.children].reduce((sum, span) => sum + span.getBoundingClientRect().width, 0), command: probe.getBoundingClientRect().width };
          probe.remove();
          return widths;
        })()`);
        assert.ok(widths, `${id} renders the output text for measurement`);
        assert.ok(Math.abs(widths.output - widths.command) < 1,
          `${id} output keeps command glyph widths after a delayed font load: ${JSON.stringify(widths)}`);
      }
      for (const [mode, surface] of [['light', '#f6e6da'], ['dark', '#e2f0ef'], ['light', null]]) {
        await read(`window.terminalTypography.setTheme(${JSON.stringify(mode)}, ${JSON.stringify(surface)})`);
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        for (const id of ['foreground', 'background']) {
          const colors = await read(`(() => {
            const probe = document.createElement('div');
            probe.style.backgroundColor = 'hsl(var(--muted) / 0.2)';
            probe.style.color = 'hsl(var(--foreground))';
            document.body.appendChild(probe);
            const expected = { background: getComputedStyle(probe).backgroundColor, foreground: getComputedStyle(probe).color };
            probe.style.color = 'color-mix(in srgb, hsl(var(--primary)) 28%, hsl(var(--background)))';
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = getComputedStyle(probe).color;
            ctx.fillRect(0, 0, 1, 1);
            expected.selection = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
            probe.remove();
            const command = document.querySelector('#${id} [data-terminal-command]');
            const output = document.querySelector('#${id} [data-terminal-output]');
            const terminal = output.querySelector('.xterm-scrollable-element');
            return { expected, surface: getComputedStyle(command.parentElement.parentElement).backgroundColor,
              command: getComputedStyle(command).backgroundColor, output: getComputedStyle(output).backgroundColor,
              text: getComputedStyle(command.querySelector('code')).color, terminal: getComputedStyle(terminal).backgroundColor,
              underlay: getComputedStyle(output.querySelector('.xterm-viewport')).backgroundColor };
          })()`);
          assert.equal(colors.command, 'rgba(0, 0, 0, 0)', `${id}: ${mode} command lets its containing surface show through`);
          assert.equal(colors.output, 'rgba(0, 0, 0, 0)', `${id}: ${mode} output shares its containing surface`);
          assert.match(colors.terminal, /^rgba\([\d., ]+, 0\)$/, `${id}: ${mode} xterm does not repaint an opaque surface`);
          assert.equal(colors.underlay, 'rgba(0, 0, 0, 0)', `${id}: ${mode} xterm's legacy viewport does not paint black underneath`);
          if (id === 'foreground') assert.equal(colors.surface, colors.expected.background,
            `${mode} execute uses the existing tool-result code surface`);
          assert.equal(colors.text, colors.expected.foreground, `${id}: ${mode} command follows the app text role`);
          const selectionForeground = await selectOutput(id);
          for (const focused of [true, false]) {
            if (!focused) await read('document.activeElement.blur()');
            await read('new Promise(resolve => requestAnimationFrame(resolve))');
            const selection = await read(`(() => {
              const terminal = document.querySelector('#${id} .xterm');
              const selected = terminal.querySelector('.xterm-decoration-top');
              return { background: getComputedStyle(terminal.querySelector('.xterm-selection div')).backgroundColor,
                textBackground: selected && getComputedStyle(selected).backgroundColor,
                foreground: selected && getComputedStyle(selected).color };
            })()`);
            const channels = selection.background.match(/[\d.]+/g).map(Number);
            assert.ok(colors.expected.selection.every((channel, index) => Math.abs(channel - channels[index]) <= 1),
              `${id}: ${mode} ${focused ? 'focused' : 'inactive'} selection blends the accent with the app surface: ${JSON.stringify(selection)}`);
            assert.equal(selection.textBackground, selection.background, 'Selected glyphs share the highlight color');
            assert.equal(selection.foreground, selectionForeground, 'Selection preserves the output text and ANSI colors');
          }
        }
      }
      await read("window.terminalTypography.setTheme('dark', '#e2f0ef')");
      await read(
        "Promise.all(document.getAnimations().filter(a => a.timeline instanceof DocumentTimeline && a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))",
      );
      const fonts = await read("window.terminalTypography.fonts");
      // Start with the ligature-enabled font visible in the reported command.
      fonts.sort((a, b) =>
        a.name === "jetbrains-mono" ? -1 : b.name === "jetbrains-mono" ? 1 : 0,
      );
      for (const font of fonts) {
        await read(`document.documentElement.style.setProperty('--font-mono', ${JSON.stringify(font.value)});
        document.fonts.load(${JSON.stringify("12px " + font.value)}).then(() => document.fonts.ready)`);
        await read(
          "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );
        if (
          process.env.CAIRNLY_TERMINAL_SCREENSHOT &&
          font.name === "jetbrains-mono"
        ) {
          await writeFile(
            process.env.CAIRNLY_TERMINAL_SCREENSHOT,
            (await win.webContents.capturePage()).toPNG(),
          );
        }
        const surfaces = await read(`(() => {
        const result = [];
        for (const id of ['foreground', 'background', 'standalone']) {
          const root = document.querySelector('#' + id + ' [data-terminal-command]') || document.getElementById(id);
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.textContent.includes('===') || node.textContent.includes('=>') || node.textContent.includes('--')) {
              const style = getComputedStyle(node.parentElement);
              result.push({ id, text: node.textContent, ligatures: style.fontVariantLigatures, weight: style.fontWeight });
            }
          }
        }
        return result;
      })()`);
        for (const id of ["foreground", "background", "standalone"]) {
          assert.ok(
            surfaces.some((surface) => surface.id === id),
            `${id} must render the operator fixture`,
          );
          if (id === 'standalone') {
            assert.equal(await read("document.querySelector('#standalone pre').textContent"),
              "=== output ===\n() => 1 !== 2\n--flag\n=== bold ===\n");
          } else {
            assert.equal(await copy(id), command + "\n=== output ===\n() => 1 !== 2\n--flag\n=== bold ===",
              `${id} copies the command and parsed output without ANSI escapes`);
            assert.equal(await read(`getComputedStyle(document.querySelector('#${id} .xterm-char-measure-element')).fontVariantLigatures`), 'none');
            assert.equal(await read(`getComputedStyle(document.querySelector('#${id} .xterm-char-measure-element')).fontSize`),
              await read(`getComputedStyle(document.querySelector('#${id} [data-terminal-command] code')).fontSize`),
              `${id} output matches the command text size`);
          }
        }
        for (const surface of surfaces) {
          assert.equal(
            surface.ligatures,
            "none",
            `${font.name}: ${surface.id}: ${surface.text}`,
          );
          assert.equal(
            surface.weight,
            surface.text.includes("=== bold ===") ? "700" : "400",
            `${font.name}: ${surface.id} must use regular text unless the command emitted ANSI bold: ${surface.text}`,
          );
        }
        assert.notEqual(
          await read(
            'getComputedStyle(document.getElementById("prose")).fontVariantLigatures',
          ),
          "none",
          "Terminal-only styling must not disable prose ligatures",
        );
      }
      // Captured output is a growing snapshot, not a new stream on every render.
      // Incomplete escape sequences continue across updates; progress lines can
      // be overwritten, and bounded tails replace the previous buffer.
      await read("window.terminalTypography.updateOutput('prefix\\n\\x1b[31')");
      await read('new Promise(resolve => requestAnimationFrame(resolve))');
      await read("window.terminalTypography.updateOutput('prefix\\n\\x1b[31mRED\\x1b[0m\\n')");
      for (const id of ['foreground', 'background']) {
        await waitFor(`document.querySelector('#${id} .xterm-accessibility-tree')?.textContent.includes('RED')`);
        assert.equal(await copy(id), command + '\nprefix\nRED');
      }
      await read("window.terminalTypography.updateOutput('loading 10%')");
      await read('new Promise(resolve => requestAnimationFrame(resolve))');
      await read("window.terminalTypography.updateOutput('loading 10%\\r\\x1b[2KDone\\n')");
      for (const id of ['foreground', 'background']) {
        await waitFor(`document.querySelector('#${id} .xterm-accessibility-tree')?.textContent.includes('Done')`);
        assert.equal(await copy(id), command + '\nDone', 'Carriage return and erase-line replace progress');
      }
      const outputFade = (id) => `document.querySelector('#${id} [data-terminal-output] .scroll-fade-y')`;
      const fadeEdges = (id) => read(`(() => {
        const style = getComputedStyle(${outputFade(id)});
        return { top: style.getPropertyValue('--scroll-fade-t').trim(), bottom: style.getPropertyValue('--scroll-fade-b').trim() };
      })()`);
      for (const id of ['foreground', 'background']) {
        assert.deepEqual(await fadeEdges(id), { top: '0px', bottom: '0px' }, `${id}: short output stays fully visible`);
      }
      const scrollback = Array.from({ length: 120 }, (_, index) => 'line ' + index).join('\n');
      await read(`window.terminalTypography.updateOutput(${JSON.stringify(scrollback)})`);
      for (const id of ['foreground', 'background']) {
        await waitFor(`document.querySelector('#${id} .xterm-accessibility-tree')?.textContent.includes('line 119')`);
        assert.notEqual((await fadeEdges(id)).top, '0px', `${id}: bottom of scrollback fades the hidden output above`);
        assert.equal((await fadeEdges(id)).bottom, '0px', `${id}: the latest line remains fully visible`);
        const scrollOutput = async (deltaY) => {
          await read(`document.querySelector('#${id} .xterm').scrollIntoView()`);
          // Synthetic Chromium events need the legacy delta normalized to the
          // opposite sign, as with real wheel input read by xterm's handler.
          await read(`(() => {
            const event = new WheelEvent('wheel', { deltaY: ${deltaY}, bubbles: true, cancelable: true });
            Object.defineProperty(event, 'wheelDeltaY', { value: ${-deltaY * 3} });
            document.querySelector('#${id} .xterm-scrollable-element').dispatchEvent(event);
          })()`);
        };
        await scrollOutput(-100000);
        await waitFor(`getComputedStyle(${outputFade(id)}).getPropertyValue('--scroll-fade-t').trim() === '0px'`);
        assert.notEqual((await fadeEdges(id)).bottom, '0px', `${id}: top of scrollback fades the hidden output below`);
        await scrollOutput(100);
        await waitFor(`getComputedStyle(${outputFade(id)}).getPropertyValue('--scroll-fade-t').trim() !== '0px'`);
        assert.notEqual((await fadeEdges(id)).bottom, '0px', `${id}: middle of scrollback fades both edges`);
        await scrollOutput(100000);
        await waitFor(`getComputedStyle(${outputFade(id)}).getPropertyValue('--scroll-fade-b').trim() === '0px'`);
        assert.equal(await copy(id), command + '\n' + scrollback, `${id}: the fade does not change copied output`);
      }
      const wrapped = Array.from({ length: 50 }, (_, index) => 'word ' + index).join(' ') + '\nnew tail';
      await read(`window.terminalTypography.updateOutput(${JSON.stringify(wrapped)})`);
      for (const id of ['foreground', 'background']) {
        await waitFor(`document.querySelector('#${id} .xterm-accessibility-tree')?.textContent.includes('new tail')`);
        assert.equal(await copy(id), command + '\n' + wrapped, 'A replacement snapshot discards prior output and preserves spaces at soft wraps');
      }
      win.setContentSize(430, 640);
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      for (const id of ['foreground', 'background']) {
        assert.equal(await copy(id), command + '\n' + wrapped, 'Resizing keeps logical output without artificial line breaks');
      }
      win.setContentSize(850, 640);
      const stop =
        "document.querySelector('#background button[aria-label=\"Stop this shell\"]')";
      await waitFor(`Boolean(${stop})`);
      const color = await read(`getComputedStyle(${stop}).backgroundColor`);
      const channels = color.match(/[\d.]+/g).map(Number);
      assert.ok(
        channels[0] > channels[1] * 1.5 &&
          channels[0] > channels[2] * 1.5 &&
          (channels[3] ?? 1) > 0.5,
        `Stop must have a visible red background without hover, got ${color}`,
      );
      // The icon-only control remains available after collapsing its output.
      await read('document.querySelector("#background button").click()');
      await waitFor('!document.querySelector("#background pre")');
      assert.equal(await read(`${stop}.disabled`), false);
      await read("window.terminalTypography.finishBackground()");
      await waitFor(`!${stop}`);
      await read("window.terminalTypography.startForeground()");
      const move = "document.querySelector('#foreground [data-execute-background-control] button')";
      await waitFor(`Boolean(${move})`);
      assert.equal(await read(`${move}.closest('[data-execute-background-control]') !== null`), true,
        'Send to background sits on the command row');
      assert.ok(await read(`${move}.getBoundingClientRect().bottom <= document.querySelector('#foreground [data-terminal-output]').getBoundingClientRect().top`),
        'The handoff control stays on the row, above the output');
      await read(`${move}.click()`);
      await waitFor("window.terminalTypography.handoffs.length === 1");
      await waitFor(`!${move}.disabled`);
      assert.ok(await read("document.querySelector('#foreground').textContent.includes('Could not send')"));
      await read("window.terminalTypography.allowHandoff()");
      await read(`${move}.click()`);
      await waitFor(`!${move}`);
      assert.deepEqual(await read("window.terminalTypography.handoffs[1]"), {
        target: { workspaceId: "terminal_typography_workspace", chatId: "terminal_typography_chat", runtimeUrl: "http://127.0.0.1:1" },
        execId: "exec-live",
      });
      // The card follows the shell it became; this fixture's shell already finished.
      assert.equal(await read("document.querySelector('#foreground [data-execute-background-status]')?.dataset.executeBackgroundStatus"), 'finished');
      assert.ok(await read("document.querySelector('#foreground').textContent.includes('Finished in background')"));
      assert.equal(await read("document.querySelector('#foreground [data-execute-background-control]') === null"), true,
        'Handoff removes the background control');
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({ ok: true, fonts: fonts.map((font) => font.name) }),
      );
      app.exit(0);
    } catch (error) {
      console.error(error, errors);
      app.exit(1);
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
