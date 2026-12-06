const assert = require('node:assert/strict');
const http = require('node:http');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeTheme,
  session,
  webContents,
} = require('electron');
process.on('uncaughtException', (error) => {
  console.error('Uncaught fixture exception:', error);
  app.exit(1);
});
process.on('unhandledRejection', (error) => {
  console.error('Unhandled fixture rejection:', error);
  app.exit(1);
});

const [root, scenario] = process.argv.slice(2);
app.setName('Cairnly Browser Regression Test');
app.setPath('userData', join(root, `profile-${scenario}-${process.pid}`));
app.disableHardwareAcceleration();
// Keep the fixture alive until asynchronous close-during-read assertions finish.
app.on('window-all-closed', () => {});
const waitFor = async (read, message) => {
  const deadline = Date.now() + 6000;
  while (!(await read())) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

app
  .whenReady()
  .then(async () => {
    const { BrowserViewManager } = require(join(root, 'manager.cjs'));
    let failRetry = true;
    const server = http.createServer((req, res) => {
      if (req.url === '/retry' && failRetry) {
        req.socket.destroy();
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        req.url?.startsWith('/frame')
          ? '<!doctype html><p>Frame</p>'
          : '<!doctype html><title>Browser fixture</title><p>needle needle needle</p><textarea id="editable">native text</textarea><a id="link" href="/child">Child</a><iframe src="/frame"></iframe>',
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    // No external requests, real profiles or imported cookies in this fixture.
    session
      .fromPartition('persist:cairnly-browser')
      .webRequest.onBeforeRequest((details, callback) => {
        const url = new URL(details.url);
        callback({
          cancel:
            url.href !== 'about:blank' &&
            (url.protocol !== 'http:' ||
              !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)),
        });
      });
    const win = new BrowserWindow({
      show: scenario === 'keyboard' || process.env.CAIRNLY_FIXTURE_SHOW === '1',
      width: 1000,
      height: 720,
      webPreferences: {
        preload:
          scenario === 'unavailable'
            ? undefined
            : join(__dirname, 'browser-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
        webviewTag: scenario === 'webview',
      },
    });
    if (scenario === 'webview') {
      require(join(root, 'webview-attach.cjs')).hardenBrowserWebviews(win);
    }
    const navigations = [];
    const rendererErrors = [];
    let failLibraryWrites = false;
    let lastVisibleBounds;
    let lastRegistration;
    win.webContents.on('console-message', ({ level, message }) => {
      if (level === 'error') {
        rendererErrors.push(message);
        console.error('Renderer:', message);
      }
    });
    const { BrowserLibraryService } = require(join(root, 'library.cjs'));
    const libraryPath = join(root, `${scenario}-${process.pid}-library.json`);
    const library = new BrowserLibraryService(
      {
        load: () =>
          existsSync(libraryPath)
            ? JSON.parse(readFileSync(libraryPath, 'utf8'))
            : null,
        save: (data) => {
          if (failLibraryWrites) throw new Error('Disk full');
          writeFileSync(libraryPath, JSON.stringify(data));
        },
      },
      (data) => {
        if (!win.isDestroyed())
          win.webContents.send('browser-library:changed', data);
      },
    );
    app.on('will-quit', () => library.dispose());
    const { ChatBrowserService } = require(join(root, 'service.cjs'));
    const { BrowserImportService } = require(join(root, 'importer.cjs'));
    const importer = new BrowserImportService(library, {
      home: join(root, 'import-home'),
      platform: process.platform,
      env: {
        LOCALAPPDATA: join(root, 'import-home/local'),
        APPDATA: join(root, 'import-home/roaming'),
        XDG_CONFIG_HOME: join(root, 'import-home/config'),
      },
    });
    const importFile = join(root, 'browsing-data.json');
    writeFileSync(
      importFile,
      JSON.stringify({
        bookmarks: [
          { url: base + '/imported-bookmark', title: 'Imported bookmark' },
          { url: base + '/imported-bookmark', title: 'Repeated bookmark' },
          { url: 'javascript:alert(1)' },
        ],
        history: [
          {
            url: base + '/imported-history',
            title: 'Imported history',
            lastVisited: 1700000000000,
            visitCount: 7,
          },
        ],
      }),
    );
    let importFileResult = importFile;
    const importProfile = join(
      root,
      process.platform === 'darwin'
        ? 'import-home/Library/Application Support/Google/Chrome/Default'
        : process.platform === 'win32'
          ? 'import-home/local/Google/Chrome/User Data/Default'
          : 'import-home/config/google-chrome/Default',
    );
    mkdirSync(importProfile, { recursive: true });
    writeFileSync(
      join(importProfile, 'Bookmarks'),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            children: [
              {
                type: 'url',
                url: base + '/profile-bookmark',
                name: 'From Chrome',
                date_added: '13344473600000000',
              },
            ],
          },
        },
      }),
    );
    const { registerBrowserImportIpc } = require(join(root, 'import-ipc.cjs'));
    registerBrowserImportIpc(
      importer,
      () => win,
      async () => importFileResult,
    );
    let manager;
    let openedTabs = 0;
    const browsers = new ChatBrowserService(
      {
        send: async (command) => {
          // The dock removing a background tab's panel: nothing to unmount.
          if (scenario === 'webview' && command.type === 'closePanel') {
            return { type: 'closePanel', commandId: command.commandId, ok: true };
          }
          assert.equal(command.type, 'openPanel');
          // browser_open_tab names no pane: the renderer resolves the chat's.
          if (scenario !== 'webview') {
            assert.equal(
              command.paneId,
              'fixture-pane',
              'new tabs stay in the owning pane',
            );
          }
          const surfaceId = `fixture-surface-${++openedTabs}`;
          const browserId = `fixture-chat::${surfaceId}`;
          // The fixture supplies the dock boundary; both the real browser service
          // and real renderer/native components handle the open and mount.
          await win.webContents.executeJavaScript(
            `window.fixtureOpenBrowser(${JSON.stringify({ browserId, surfaceId, url: command.panel.url })})`,
          );
          return {
            type: 'openPanel',
            commandId: command.commandId,
            ok: true,
            paneId: 'fixture-pane',
            panelId: surfaceId,
            kind: 'browser',
          };
        },
      },
      {
        createNativeViews: (record, forget, openTab) => {
          manager = new BrowserViewManager(
            () => win,
            record,
            forget,
            openTab,
            library,
          );
          return manager;
        },
        nativeReadyTimeoutMs: 1000,
      },
    );
    const visibleReports = [];
    let acceptedFocusRequests = 0;
    const observe = (method, before, after = () => {}) => {
      const original = browsers[method].bind(browsers);
      browsers[method] = (...args) => {
        before(...args);
        const finish = (result) => {
          after(result, ...args);
          return result;
        };
        const result = original(...args);
        return result && typeof result.then === 'function'
          ? result.then(finish)
          : finish(result);
      };
    };
    observe('registerNativeView', (args) => { lastRegistration = args; });
    observe('updateNativeBounds', (args) => {
      if (args.bounds.visible) {
        lastVisibleBounds = args;
        visibleReports.push(args);
      }
    });
    observe('navigate', () => {}, (_state, args) => {
      navigations.push(args.url);
    });
    observe('focus', () => {}, (accepted) => {
      if (accepted) acceptedFocusRequests++;
    });
    // Exercise the production browser/library IPC registration, not a parallel
    // implementation of the browser API in the fixture.
    const { registerChatBrowserIpc } = require(join(root, 'browser-ipc.cjs'));
    registerChatBrowserIpc(browsers, {
      get: () => ({ dismissedAt: 1 }),
      set: () => {},
    }, library);
    ipcMain.handle('fixture-browser-command', async (_event, method, args) => {
      if (method === 'libraryFailure') {
        failLibraryWrites = args;
        return;
      }
      if (method === 'importFileResult') {
        importFileResult = args;
        return;
      }
      throw new Error(`Unknown fixture control: ${method}`);
    });
    const read = async (source) => {
      try {
        return await win.webContents.executeJavaScript(source, true);
      } catch (error) {
        console.error('Fixture script failed:', source);
        throw error;
      }
    };
    try {
      const host = pathToFileURL(join(root, 'index.html'));
      host.searchParams.set('page', base + '/page');
      await win.loadURL(host.href);
      if (scenario === 'unavailable') {
        await waitFor(
          () =>
            read(
              'document.querySelector("[role=alert]")?.textContent.includes("Browser tab is unavailable")',
            ),
          'missing preload presents a recoverable unavailable message',
        );
      } else if (scenario === 'webview') {
        // Browser tabs hosted in <webview> elements, driven the way the agent
        // drives them: through the desktop MCP's tool router.
        const { DesktopMcpToolRouter } = require(join(root, 'mcp-router.cjs'));
        const router = new DesktopMcpToolRouter({
          browsers,
          artifacts: { render: async () => { throw new Error('unused'); } },
        });
        const call = (tool, input = {}) => router.call(tool, input, {
          workspaceId: 'fixture-workspace', chatId: 'fixture-chat',
        });
        const guestFor = (prefix) => webContents.getAllWebContents()
          .find((wc) => wc.getType() === 'webview' && wc.getURL().startsWith(prefix));
        const element = (browserId) => `document.querySelector('webview[data-browser-id=${JSON.stringify(browserId)}]')`;
        const placement = (browserId) => read(`(() => {
          const el = ${element(browserId)};
          if (!el) return null;
          const anchor = document.querySelector('[data-native-surface-anchor]');
          const a = anchor?.getBoundingClientRect();
          const w = el.getBoundingClientRect();
          return {
            zIndex: el.style.zIndex,
            onAnchor: Boolean(a) && Math.abs(a.x - w.x) + Math.abs(a.y - w.y)
              + Math.abs(a.width - w.width) + Math.abs(a.height - w.height) < 2,
          };
        })()`);
        const saveShot = (name, dataUrl) => {
          if (!process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR) return;
          mkdirSync(process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR, { recursive: true });
          writeFileSync(join(process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR, `${name}.png`),
            Buffer.from(dataUrl.split(',')[1], 'base64'));
        };
        const appShot = async (name) => {
          if (!process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR) return;
          await new Promise((resolve) => setTimeout(resolve, 150));
          saveShot(name, (await win.webContents.capturePage()).toDataURL());
        };

        await waitFor(() => manager.get('fixture-browser')?.loadingState === 'idle', 'page must finish loading');
        const page = guestFor(base + '/page');
        assert.ok(page, 'the page is a <webview> guest');
        assert.equal(page.hostWebContents, win.webContents);
        assert.ok(!win.contentView.children.some((view) => view.webContents === page),
          'no native view hosts the page');
        await waitFor(async () => {
          const at = await placement('fixture-browser');
          return at?.zIndex === '20' && at.onAnchor;
        }, 'the webview sits exactly over the panel slot');
        await appShot('webview-presented');

        // 1. Agent tools on the tab the user is looking at.
        const listed = await call('browser_list_tabs');
        assert.deepEqual(listed.tabs.map((tab) => tab.browserId), ['fixture-browser']);
        const shot = await call('browser_screenshot', { browserId: 'fixture-browser' });
        assert.match(shot.screenshot.dataUrl, /^data:image\/png;base64,/);
        saveShot('agent-screenshot-visible', shot.screenshot.dataUrl);
        const { snapshot } = await call('browser_snapshot', { browserId: 'fixture-browser' });
        const textbox = snapshot.nodes.find((node) => node.role === 'textbox' && node.ref);
        assert.ok(textbox, `snapshot finds the textarea: ${JSON.stringify(snapshot.nodes.slice(0, 12))}`);
        assert.equal((await call('browser_click', { browserId: 'fixture-browser', ref: textbox.ref })).clicked, true);
        assert.equal((await call('browser_type', { browserId: 'fixture-browser', ref: textbox.ref, text: ' typed by agent' })).typed, true);
        assert.match(await page.executeJavaScript('document.querySelector("#editable").value'), /typed by agent/);
        const pointer = await call('browser_click', { browserId: 'fixture-browser', x: 5, y: 5 });
        assert.equal(pointer.clicked, true, 'coordinate clicks land in the guest');

        // The page follows the app's light or dark, though it sets no colours.
        const pageCorner = async () => {
          const [b, g, r, alpha] = (await page.capturePage({ x: 2, y: 2, width: 1, height: 1 })).toBitmap();
          assert.equal(alpha, 255, 'the page paints its own background');
          return r + g + b;
        };
        await page.executeJavaScript('document.documentElement.style.background = "white"');
        nativeTheme.themeSource = 'dark';
        await waitFor(async () => (await pageCorner()) < 150, 'a light-only page turns dark with the app');
        await appShot('webview-dark-page');
        nativeTheme.themeSource = 'light';
        await waitFor(async () => (await pageCorner()) > 600, 'and light again with it');
        nativeTheme.themeSource = 'system';

        // 2. An app overlay over the page covers it by stacking: nothing hides.
        await read(`(() => {
          const overlay = document.createElement('div');
          overlay.id = 'fixture-overlay';
          overlay.textContent = 'App menu over the page';
          Object.assign(overlay.style, {
            position: 'fixed', zIndex: '50', left: '40%', top: '40%', width: '30%', height: '20%',
            background: 'rgb(220, 38, 38)', color: 'white', font: '20px sans-serif', padding: '12px',
          });
          document.body.append(overlay);
        })()`);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal((await placement('fixture-browser')).zIndex, '20', 'an overlay does not park the page');
        assert.equal(await read(`(() => {
          const o = document.querySelector('#fixture-overlay').getBoundingClientRect();
          return document.elementFromPoint(o.x + o.width / 2, o.y + o.height / 2)?.id;
        })()`), 'fixture-overlay', 'the overlay is on top of the page');
        await appShot('webview-under-overlay');
        await read(`document.querySelector('#fixture-overlay').remove()`);
        // The real browser menu (a Base UI portal) over the live page.
        await read(`document.querySelector('button[aria-label="Browser menu"]').click()`);
        await waitFor(() => read('Boolean(document.querySelector("[role=menu]"))'), 'browser menu opens');
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal((await placement('fixture-browser')).zIndex, '20', 'an open menu does not park the page');
        assert.equal(await read(`(() => {
          const menu = document.querySelector('[role=menu]');
          const r = menu.getBoundingClientRect();
          return menu.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height - 8));
        })()`), true, 'the menu is on top of the page');
        await appShot('webview-under-browser-menu');
        await read(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        await read(`document.querySelector('[role=menu]') && document.querySelector('button[aria-label="Browser menu"]').click()`);
        await waitFor(() => read('!document.querySelector("[role=menu]")'), 'browser menu closes');
        // The omnibox suggestions over the live page.
        await read(`(() => {
          const input = document.querySelector('input[aria-label="Address and search"]');
          input.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'needle');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(() => read('Boolean(document.querySelector("[role=listbox]"))'), 'omnibox suggestions open');
        assert.equal((await placement('fixture-browser')).zIndex, '20', 'open suggestions do not park the page');
        assert.equal(await read(`(() => {
          const list = document.querySelector('[role=listbox]').parentElement;
          const r = list.getBoundingClientRect();
          return list.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 6));
        })()`), true, 'the suggestions are on top of the page');
        await appShot('webview-under-omnibox');
        await read(`document.querySelector('input[aria-label="Address and search"]').blur()`);
        await waitFor(() => read('!document.querySelector("[role=listbox]")'), 'suggestions close');

        // 3. The agent opens a tab in the background, as browser_open_tab does.
        //    The fixture has one panel, so the old tab's panel unmounts: the
        //    same thing a chat switch does to it.
        await page.executeJavaScript('window.retentionMarker = "same document"');
        const opened = await call('browser_open_tab', { url: base + '/child' });
        const childId = opened.tab.browserId;
        await waitFor(() => manager.get(childId)?.loadingState === 'idle', 'the agent tab loads');
        await waitFor(async () => (await placement(childId))?.zIndex === '20', 'the agent tab is shown');
        assert.equal((await placement('fixture-browser')).zIndex, '-2', 'the old tab is parked');
        assert.equal(page.isDestroyed(), false, 'a parked tab keeps its page');
        assert.equal(await page.executeJavaScript('window.retentionMarker'), 'same document');

        // 4. The agent keeps driving the parked (background) tab.
        const parkedShot = await call('browser_screenshot', { browserId: 'fixture-browser' });
        assert.match(parkedShot.screenshot.dataUrl, /^data:image\/png;base64,/);
        saveShot('agent-screenshot-parked', parkedShot.screenshot.dataUrl);
        const parkedSnapshot = await call('browser_snapshot', { browserId: 'fixture-browser' });
        assert.ok(parkedSnapshot.snapshot.nodes.some((node) => node.role === 'textbox'));
        assert.equal((await call('browser_type', { browserId: 'fixture-browser', ref: textbox.ref, text: ' while parked' })).typed, true);
        assert.match(await page.executeJavaScript('document.querySelector("#editable").value'), /while parked/);
        await page.executeJavaScript(`window.keys = [];
          document.addEventListener('keydown', (e) => window.keys.push(e.key + ':' + e.isTrusted));`);
        for (const key of ['Enter', 'ArrowDown', 'Escape']) {
          assert.equal((await call('browser_press_key', { browserId: 'fixture-browser', key })).pressed, true);
        }
        await waitFor(async () => (await page.executeJavaScript('window.keys.join()')) === 'Enter:true,ArrowDown:true,Escape:true',
          'key presses reach a parked tab as trusted events');
        assert.equal((await call('browser_press_key', { browserId: 'fixture-browser', key: '!' })).pressed, true);
        // Enter's trusted keypress put a real newline in the textarea first.
        assert.match(await page.executeJavaScript('document.querySelector("#editable").value'), /while parked\n!$/);
        const link = parkedSnapshot.snapshot.nodes.find((node) => node.role === 'link' && node.ref);
        assert.ok(link, 'snapshot finds the link');
        assert.equal((await call('browser_click', { browserId: 'fixture-browser', ref: link.ref })).clicked, true);
        await waitFor(() => page.getURL() === base + '/child', 'a click on a parked tab follows its link');
        await call('browser_navigate_back', { browserId: 'fixture-browser' });
        await waitFor(() => page.getURL() === base + '/page', 'and back');

        // 5. With no panel mounted at all, both pages survive and stay drivable.
        await read('window.fixtureSetBrowserMounted(false)');
        await waitFor(async () => (await placement(childId))?.zIndex === '-2', 'unmounting parks the agent tab');
        const unmountedShot = await call('browser_screenshot', { browserId: childId });
        assert.match(unmountedShot.screenshot.dataUrl, /^data:image\/png;base64,/);
        saveShot('agent-screenshot-unmounted', unmountedShot.screenshot.dataUrl);
        await read('window.fixtureSetBrowserMounted(true)');
        await waitFor(async () => (await placement(childId))?.zIndex === '20', 'remounting shows the same tab again');

        // 6. Closing a tab destroys its page and removes its element.
        assert.equal((await call('browser_close_tab', { browserId: 'fixture-browser' })).closed, true);
        await waitFor(() => page.isDestroyed(), 'closing the tab destroys its page');
        await waitFor(async () => (await placement('fixture-browser')) === null, 'its webview element goes too');

        // 7. The cost: a renderer reload takes every webview page with it.
        const child = guestFor(base + '/child');
        assert.ok(child);
        win.webContents.reload();
        await waitFor(() => child.isDestroyed(), 'a renderer reload destroys webview pages');
        await waitFor(() => !manager.get(childId), 'main forgets the destroyed page');
        await assert.rejects(call('browser_screenshot', { browserId: childId }), /not found/);
      } else {
        await waitFor(
          () => manager.get('fixture-browser')?.loadingState === 'idle',
          'page must finish loading',
        );
        const page = webContents
          .getAllWebContents()
          .find((wc) => wc !== win.webContents && wc.getURL().startsWith(base));
        assert.ok(page, 'real native page must exist');
        const view = win.contentView.children.find(
          (view) => view.webContents === page,
        );
        assert.ok(view);
        await waitFor(
          () => view.getVisible(),
          'real BrowserPanel must show the native view',
        );
        const fill = async (selector, value) =>
          read(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        if (!input) throw new Error('Missing fixture input: ' + ${JSON.stringify(selector)});
      input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
        const click = (selector) =>
          read(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const readNode = (selector, expression) =>
          read(
            `document.querySelector(${JSON.stringify(selector)})${expression}`,
          );
        const screenshot = async (name) => {
          if (!process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR) return;
          mkdirSync(process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR, { recursive: true });
          await new Promise((resolve) => setTimeout(resolve, 100));
          writeFileSync(
            join(process.env.CAIRNLY_BROWSER_ARTIFACTS_DIR, `${name}.png`),
            (await win.webContents.capturePage()).toPNG(),
          );
        };
        if (scenario === 'visibility') {
          await read('window.fixtureSetBrowserVisible(false)');
          await waitFor(
            () => !view.getVisible(),
            'inactive tab hides its native view',
          );
          const start = visibleReports.length;
          await new Promise((resolve) => setTimeout(resolve, 700));
          assert.equal(
            visibleReports.length,
            start,
            'queued layout work cannot report an inactive tab as visible',
          );
          assert.equal(
            view.getVisible(),
            false,
            'native view stays hidden after settling',
          );
          await read('window.fixtureSetBrowserVisible(true)');
          await waitFor(
            () => view.getVisible(),
            'reactivating the tab restores the same page',
          );
        } else if (scenario === 'responsive') {
          await click('button[aria-label="Go to new tab"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'local new-tab page appears',
          );
          win.setSize(320, 720);
          await waitFor(
            () => read('window.innerWidth === 320'),
            'narrow layout settles',
          );
          assert.ok(
            await read(
              'document.querySelector("input[role=combobox]").getBoundingClientRect().width >= 100',
            ),
            'address field stays usable at narrow pane widths',
          );
          assert.equal(
            await read(
              'document.documentElement.scrollWidth <= window.innerWidth',
            ),
            true,
            'browser does not overflow narrow panes',
          );
          await screenshot('new-tab-320');
        } else if (scenario === 'new-tab-creation') {
          await click('button[aria-label="New tab"]');
          await waitFor(
            () => manager.listAll().length === 2,
            'new tab creates a separate native page',
          );
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'new tab starts on the local page',
          );
          assert.equal(
            page.isDestroyed(),
            false,
            'opening a tab preserves the previous page',
          );
          assert.equal(
            view.getVisible(),
            false,
            'previous native page cannot cover the new tab',
          );
          assert.equal(page.getURL(), base + '/page');
          await fill('input[aria-label="Search the web"]', base + '/child');
          await read(
            'document.querySelector("[data-browser-new-tab] form").requestSubmit()',
          );
          await waitFor(
            () =>
              webContents
                .getAllWebContents()
                .some((wc) => wc !== page && wc.getURL() === base + '/child'),
            'new tab owns its navigation',
          );
          assert.equal(
            page.getURL(),
            base + '/page',
            'new-tab navigation leaves the old page intact',
          );
          const secondPage = webContents.getAllWebContents().find(
            (wc) => wc !== page && wc.getURL() === base + '/child',
          );
          let prevented = false;
          secondPage.emit('before-input-event', {
            preventDefault() { prevented = true; },
          }, {
            type: 'keyDown', key: 't', alt: false, shift: false,
            meta: process.platform === 'darwin',
            control: process.platform !== 'darwin',
          });
          await waitFor(
            () => manager.listAll().length === 3,
            'native new-tab shortcut creates a browser tab in the same pane',
          );
          assert.equal(prevented, true, 'the page cannot consume the new-tab shortcut');
          assert.equal(secondPage.isDestroyed(), false);
          assert.equal(secondPage.getURL(), base + '/child');
          await waitFor(
            () => read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'shortcut-created tab starts locally',
          );
          await fill('input[aria-label="Address and search"]', 'draft');
          await read(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
            key: 't', metaKey: ${process.platform === 'darwin'},
            ctrlKey: ${process.platform !== 'darwin'}, bubbles: true, cancelable: true,
          }))`);
          await waitFor(
            () => manager.listAll().length === 4,
            'the same new-tab shortcut works from browser chrome',
          );
        } else if (scenario === 'chat-retention') {
          const originalPageId = page.id;
          await page.executeJavaScript(`
            document.querySelector('#editable').value = 'Keep this draft';
            window.retentionMarker = 'same document';
            const spacer = document.createElement('div');
            spacer.style.height = '3000px';
            document.body.append(spacer);
            window.scrollTo(0, 300);
            history.pushState({}, '', '/page#kept');
          `);
          const other = {
            browserId: 'fixture-other-chat::other-surface',
            surfaceId: 'other-surface',
            chatId: 'fixture-other-chat',
            url: base + '/other-chat',
          };
          await read(`window.fixtureOpenBrowser(${JSON.stringify(other)})`);
          await waitFor(
            () => manager.get(other.browserId)?.loadingState === 'idle' && !view.getVisible(),
            'switching chats hides the old page and opens the new one',
          );
          // The same pane now reports only the new chat's restored tabs.
          browsers.reconcilePane('fixture-pane', new Set([other.surfaceId]), Date.now(), {
            workspaceId: 'fixture-workspace', chatId: other.chatId,
          });
          // Browse in the new chat before returning. Completing real navigation
          // also lets deferred lease teardown run, rather than racing a remount.
          await browsers.navigate({ browserId: other.browserId, url: base + '/other-chat-next' });
          assert.equal(page.isDestroyed(), false, 'switching chats must retain the old native document');
          assert.equal(browsers.listByChat('fixture-chat').length, 1);
          assert.equal(view.getVisible(), false, 'the retained page stays hidden');

          await read(`window.fixtureOpenBrowser(${JSON.stringify({
            browserId: 'fixture-browser', surfaceId: 'fixture-surface',
            chatId: 'fixture-chat', url: base + '/page#kept',
          })})`);
          await waitFor(() => view.getVisible(), 'returning to the chat presents its retained page');
          const returned = webContents.getAllWebContents().find((wc) => wc.id === originalPageId);
          assert.equal(returned, page, 'returning must reuse the same WebContents');
          assert.deepEqual(await page.executeJavaScript(`({
            draft: document.querySelector('#editable').value,
            marker: window.retentionMarker, scroll: window.scrollY,
          })`), { draft: 'Keep this draft', marker: 'same document', scroll: 300 });
          assert.equal(page.getURL(), base + '/page#kept');

          browsers.detachNativeView({ browserId: 'fixture-browser' });
          await waitFor(() => page.isDestroyed(), 'explicitly closing the tab still destroys its page');
          assert.ok(manager.get(other.browserId), 'closing one chat tab leaves the other chat intact');
          browsers.destroyPane('fixture-pane');
          await waitFor(() => manager.listAll().length === 0, 'closing the pane still releases retained pages');
        } else if (scenario === 'presentation') {
          const oldBounds = lastVisibleBounds;
          const oldRegistration = lastRegistration;
          const viewport = view.getBounds();
          await read('window.fixtureSetBrowserMounted(false)');
          await waitFor(
            () =>
              !view.getVisible() && !win.contentView.children.includes(view),
            'unmount must detach the native surface',
          );
          assert.equal(
            page.isDestroyed(),
            false,
            'unmount must preserve the browser tab',
          );
          manager.updateBounds({
            ...oldBounds,
            sequence: (oldBounds.sequence ?? 0) + 100,
          });
          assert.equal(
            view.getVisible(),
            false,
            'late geometry must not resurrect an unmounted native view',
          );
          assert.equal(
            win.contentView.children.includes(view),
            false,
            'late geometry cannot reattach an unmounted view',
          );
          assert.deepEqual(
            view.getBounds(),
            viewport,
            'temporary hiding must preserve the page viewport',
          );
          const next = {
            ...oldRegistration,
            rendererInstanceId: 'next-fixture-mount',
          };
          manager.register(next);
          assert.equal(
            view.getVisible(),
            false,
            'remount waits for fresh measured geometry',
          );
          manager.updateBounds({ ...oldBounds, sequence: 999 });
          assert.equal(
            view.getVisible(),
            false,
            'geometry from the previous mount is rejected',
          );
          manager.updateBounds({
            browserId: 'fixture-browser',
            rendererInstanceId: next.rendererInstanceId,
            sequence: 2,
            bounds: { ...oldBounds.bounds, x: 40 },
          });
          assert.equal(
            view.getVisible(),
            true,
            'current mount with fresh layout can show',
          );
          manager.updateBounds({
            browserId: 'fixture-browser',
            rendererInstanceId: next.rendererInstanceId,
            sequence: 1,
            bounds: { ...oldBounds.bounds, visible: false },
          });
          assert.equal(
            view.getVisible(),
            true,
            'out-of-order hide cannot override newer presentation',
          );
        } else if (scenario === 'keyboard') {
          win.show();
          win.focus();
          app.focus({ steal: true });

          await read('document.activeElement?.blur()');
          page.emit(
            'before-input-event',
            { preventDefault() {} },
            {
              type: 'keyDown',
              key: 'l',
              alt: false,
              shift: false,
              meta: true,
              control: true,
            },
          );
          await waitFor(
            () =>
              read(
                'document.activeElement?.getAttribute("aria-label") === "Address and search"',
              ),
            'native address shortcut must focus the omnibar',
          );
          page.emit(
            'before-input-event',
            { preventDefault() {} },
            {
              type: 'keyDown',
              key: 'd',
              alt: false,
              shift: false,
              meta: true,
              control: true,
            },
          );
          await waitFor(
            () =>
              read(
                'Boolean(document.querySelector(\'input[aria-label="Bookmark name"]\'))',
              ),
            'native bookmark shortcut opens the editor',
          );

          await read(
            'document.querySelector("[role=dialog]").dispatchEvent(new KeyboardEvent("keydown", {key:"Escape",bubbles:true}))',
          );
          await waitFor(
            () => read('!document.querySelector("[role=dialog]")'),
            'bookmark editor closes',
          );
          await fill('input[aria-label="Address and search"]', base + '/child');
          await read(
            'document.querySelector("input[role=combobox]").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter",bubbles:true,cancelable:true}))',
          );
          await waitFor(
            () =>
              page.getURL() === base + '/child' &&
              manager.get('fixture-browser').loadingState === 'idle',
            'address navigation completes',
          );
          await waitFor(
            () => acceptedFocusRequests > 0,
            'address navigation hands focus to a current visible surface',
          );
          if (win.isFocused())
            await waitFor(
              () => page.isFocused(),
              'foreground navigation returns keyboard focus to the page',
            );
          else
            console.log(
              'OS focus assertion unavailable: fixture window is not foreground',
            );
          await fill('input[aria-label="Address and search"]', 'draft search');
          const platform = process.platform;
          assert.equal(
            await read(
              `(() => { const e = new KeyboardEvent('keydown', {key:'h',metaKey:${platform === 'darwin'},ctrlKey:${platform !== 'darwin'},bubbles:true,cancelable:true});document.querySelector('input[role=combobox]').dispatchEvent(e);return e.defaultPrevented; })()`,
            ),
            platform !== 'darwin',
            'macOS hide-app shortcut is not intercepted as history',
          );
        } else if (scenario === 'overlay') {
          await read(
            `(() => { const overlay = document.createElement('div'); overlay.id = 'fixture-overlay'; overlay.style.cssText = 'position:fixed;left:100px;top:100px;width:300px;height:300px;z-index:9999;background:white;opacity:0'; document.body.append(overlay); })()`,
          );
          await new Promise((resolve) => setTimeout(resolve, 700));
          assert.equal(
            view.getVisible(),
            true,
            'nonpainting overlay does not suppress native content',
          );
          const viewport = view.getBounds();
          await read(
            'document.getElementById("fixture-overlay").style.opacity = "1"',
          );
          await waitFor(
            () => !view.getVisible(),
            'opening an existing overlay by style change must hide the native view',
          );
          assert.deepEqual(
            view.getBounds(),
            viewport,
            'overlay suppression preserves browser viewport',
          );
          await read(
            'document.getElementById("fixture-overlay").style.opacity = "0"',
          );
          await waitFor(
            () => view.getVisible(),
            'closing the overlay restores native presentation',
          );
        } else if (scenario === 'omnibar') {
          assert.equal(
            await read(
              'Boolean(document.querySelector(\'input[role="combobox"][aria-label="Address and search"]\'))',
            ),
            true,
            'omnibar exposes accessible autocomplete',
          );
          library.update({
            type: 'saveBookmark',
            url: base + '/child',
            title: 'Saved article',
          });
          await fill('input[aria-label="Address and search"]', 'Saved');
          await waitFor(
            () =>
              read(
                'document.querySelector("[role=listbox]")?.textContent.includes("Saved article")',
              ),
            'omnibar searches bookmarks',
          );
          await waitFor(
            () => !view.getVisible(),
            'native page yields to suggestions',
          );
          await screenshot('omnibar');
          await click('[role=option][data-kind=bookmark]');
          await waitFor(
            () => page.getURL() === base + '/child',
            'accepting a bookmark suggestion navigates',
          );
          await waitFor(
            () => view.getVisible(),
            'native view returns when suggestions close',
          );
        } else if (scenario === 'new-tab') {
          assert.equal(
            await read(
              'Boolean(document.querySelector(\'button[aria-label="Go to new tab"]\'))',
            ),
            true,
            'browser must offer a local new-tab page',
          );
          library.update({
            type: 'saveBookmark',
            url: base + '/child',
            title: 'Saved article',
          });
          await click('button[aria-label="Go to new tab"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'new-tab page renders',
          );
          await waitFor(
            () => !view.getVisible(),
            'native blank page cannot cover the new tab',
          );
          await new Promise((resolve) => setTimeout(resolve, 700));
          assert.equal(
            view.getVisible(),
            false,
            'queued layout retries must not cover the local new-tab page',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-browser-new-tab]").textContent.includes("Saved article")',
            ),
            true,
            'new tab exposes saved bookmarks',
          );
          await screenshot('new-tab-wide');
          win.setSize(390, 720);
          await screenshot('new-tab-narrow');
          win.setSize(1000, 720);
          await click('[data-browser-new-tab] button[data-url]');
          await waitFor(
            () => page.getURL() === base + '/child',
            'new-tab bookmark navigates the page',
          );
          await waitFor(
            () => view.getVisible(),
            'page returns after new-tab navigation',
          );
        } else if (scenario === 'history-shutdown') {
          await page.executeJavaScript(
            'history.pushState({}, "", "/quit-pending")',
          );
          await waitFor(
            () =>
              library
                .snapshot()
                .history.some((item) => item.url === base + '/quit-pending'),
            'native navigation queues history before quit',
          );
          // This final metadata event and the teardown below run in the same
          // main-process turn, so success depends on the quit drain.
          library.updatePage(base + '/quit-pending', {
            title: 'Flushed at quit',
          });
          const saved = existsSync(libraryPath)
            ? JSON.parse(readFileSync(libraryPath, 'utf8'))
            : { history: [] };
          assert.ok(
            !saved.history.some((item) => item.title === 'Flushed at quit'),
          );
        } else if (scenario === 'history') {
          assert.equal(
            await read(
              'Boolean(document.querySelector(\'button[aria-label="History"]\'))',
            ),
            true,
            'browser must expose history',
          );
          await click('button[aria-label="History"]');
          await waitFor(
            () => !view.getVisible(),
            'native content yields to history',
          );
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-library]")?.textContent.includes("Browser fixture")',
              ),
            'history shows visited pages',
          );
          await screenshot('history');
          await fill(
            'input[aria-label="Search history"]',
            'not-a-visited-page',
          );
          assert.equal(
            await read(
              'document.querySelectorAll("[data-library-entry]").length',
            ),
            0,
            'history search filters entries',
          );
          await fill('input[aria-label="Search history"]', '');
          await click('button[aria-label="Remove from history"]');
          await waitFor(
            () => library.snapshot().history.length === 0,
            'individual history entries can be removed',
          );
        } else if (scenario === 'import-owner-cleanup') {
          const ownerId = win.webContents.id;
          const [profile] = await read(
            'window.electronAPI.getBrowserImportProfiles()',
          );
          let latePreview;
          const original = importer.prepareProfile.bind(importer);
          importer.prepareProfile = async (...args) => {
            const preparing = original(...args);
            win.destroy();
            latePreview = await preparing;
            return latePreview;
          };
          void read(
            `window.electronAPI.prepareBrowserImport(${JSON.stringify({ source: 'profile', profileId: profile.id, bookmarks: true, history: false })}).catch(() => null)`,
          ).catch(() => null);
          await waitFor(
            () => Boolean(latePreview),
            'profile read completes after its window closes',
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
          assert.throws(
            () => importer.apply(ownerId, latePreview.token),
            /preview|expired/i,
            'a late preview must be discarded when the owning window closes',
          );
          assert.equal(library.snapshot().bookmarks.length, 0);
        } else if (scenario === 'import-boundary') {
          const other = new BrowserWindow({
            show: false,
            webPreferences: {
              preload: join(__dirname, 'browser-preload.cjs'),
              sandbox: true,
              contextIsolation: true,
            },
          });
          try {
            await other.loadURL('data:text/html,<p>Untrusted window</p>');
            const denied = await other.webContents.executeJavaScript(
              'window.electronAPI.getBrowserImportProfiles().then(() => false, () => true)',
            );
            assert.equal(
              denied,
              true,
              'a different window must not read browser profiles through the import IPC',
            );
            const preview = await read(
              'window.electronAPI.prepareBrowserImport({source:"file",path:"/not-a-selected-file",bookmarks:true,history:true})',
            );
            assert.equal(
              preview.source,
              'browsing-data.json',
              'file import uses the native picker result, never a renderer-supplied path',
            );
            assert.equal(preview.bookmarks, 1);
            await read(
              `window.electronAPI.cancelBrowserImport(${JSON.stringify(preview.token)})`,
            );
          } finally {
            other.destroy();
          }
        } else if (scenario === 'import-profile') {
          const before = readFileSync(join(importProfile, 'Bookmarks'));
          await click('button[aria-label="History"]');
          await click('[data-library-import]');
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-import] select").options.length > 1',
              ),
            'installed profiles appear',
          );
          await read(
            '(() => { const select = document.querySelector("[data-browser-import] select"); select.value=select.options[1].value; select.dispatchEvent(new Event("change",{bubbles:true})); })()',
          );
          await waitFor(
            () =>
              readNode('[data-browser-import] [id$="-history"]', '.disabled'),
            'unavailable profile history is disabled',
          );
          assert.equal(
            await readNode(
              '[data-browser-import] [id$="-history"]',
              '.getAttribute("aria-checked")',
            ),
            'false',
          );
          assert.equal(
            await readNode(
              '[data-browser-import] [id$="-bookmarks"]',
              '.getAttribute("aria-checked")',
            ),
            'true',
            'switching to a bookmark-only profile selects the available category',
          );
          await read('window.fixtureSetLanguage("zh-CN")');
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-import]").textContent.includes("导入浏览数据")',
              ),
            'import copy is translated',
          );
          await screenshot('import-profile-chinese');
          await click('[data-prepare-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-preview]"))'),
            'profile is previewed',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-import-preview-history]").textContent.trim()',
            ),
            '0',
          );
          await click('[data-apply-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-complete]"))'),
            'profile import completes',
          );
          assert.equal(library.snapshot().bookmarks[0].title, 'From Chrome');
          assert.equal(
            library.snapshot().history.length,
            1,
            'unchecked history stays unchanged',
          );
          assert.deepEqual(
            readFileSync(join(importProfile, 'Bookmarks')),
            before,
            'source profile is read-only',
          );
        } else if (scenario === 'import') {
          await read(
            'document.querySelector(\'button[aria-label="Browser menu"]\').dispatchEvent(new PointerEvent("pointerdown", {button:0,bubbles:true,cancelable:true}))',
          );
          await waitFor(
            () => read('Boolean(document.querySelector("[role=menu]"))'),
            'browser menu opens',
          );
          assert.equal(
            await read(
              'Boolean(document.querySelector("[data-browser-import-menu]"))',
            ),
            true,
            'browser menu must expose browsing-data import',
          );
          await click('[data-browser-import-menu]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-import]"))'),
            'import dialog opens',
          );
          await waitFor(
            () => !view.getVisible(),
            'native page yields to the import dialog',
          );
          await new Promise((resolve) => setTimeout(resolve, 700));
          assert.equal(
            view.getVisible(),
            false,
            'queued bounds work cannot cover the import dialog',
          );
          await screenshot('import-source');
          await read('window.browserFixture.setImportFileResult(null)');
          await click('[data-prepare-import]');
          await waitFor(
            () =>
              read('!document.querySelector("[data-prepare-import]").disabled'),
            'file-picker cancellation returns to source selection',
          );
          assert.equal(
            await read(
              'Boolean(document.querySelector("[data-import-error]"))',
            ),
            false,
            'cancelling the picker is not an error',
          );
          await read(
            `window.browserFixture.setImportFileResult(${JSON.stringify(importFile)})`,
          );
          await click('[data-prepare-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-preview]"))'),
            'source is previewed before import',
          );
          assert.equal(
            library.snapshot().bookmarks.length,
            0,
            'preview has no persistence side effects',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-import-preview-bookmarks]").textContent.trim()',
            ),
            '1',
            'preview counts unique bookmarks',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-import-preview-history]").textContent.trim()',
            ),
            '1',
          );
          await screenshot('import-preview');
          win.setSize(390, 720);
          await waitFor(
            () => read('window.innerWidth < 420'),
            'renderer observes the narrow window',
          );
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-import]").getBoundingClientRect().width <= window.innerWidth',
              ),
            'import fits a narrow window',
          );
          await screenshot('import-narrow');
          win.setSize(1000, 720);
          await waitFor(
            () => read('window.innerWidth > 800'),
            'renderer observes the wider window',
          );
          await read('window.browserFixture.setLibraryFailure(true)');
          await click('[data-apply-import]');
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-import-error]")?.textContent.includes("Disk full")',
              ),
            'persistence failure is shown',
          );
          assert.equal(library.snapshot().bookmarks.length, 0);
          await read('window.browserFixture.setLibraryFailure(false)');
          await click('[data-apply-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-complete]"))'),
            'failed import can be retried using the same preview',
          );
          assert.equal(library.snapshot().bookmarks.length, 1);
          assert.equal(
            library
              .snapshot()
              .history.find((entry) => entry.url === base + '/imported-history')
              .visitCount,
            7,
          );
          await screenshot('import-complete');
          await click('[data-import-done]');
          await waitFor(
            () => view.getVisible(),
            'closing import restores the native page',
          );
          await click('button[aria-label="Bookmarks"]');
          await waitFor(
            () =>
              readNode(
                '[role=menu][aria-label="Bookmarks"]',
                '?.textContent.includes("Imported bookmark")',
              ),
            'import updates the renderer library',
          );
          await click('[data-browser-all-bookmarks]');
          assert.equal(
            await read(
              'Boolean(document.querySelector("[data-library-import]"))',
            ),
            true,
            'bookmark manager also exposes import',
          );
          await click('[data-library-import]');
          await click('[data-prepare-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-preview]"))'),
            'repeat import can be previewed',
          );
          await click('[data-apply-import]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-import-complete]"))'),
            'repeat import completes',
          );
          assert.equal(
            library.snapshot().bookmarks.length,
            1,
            'reimport does not duplicate bookmarks',
          );
          assert.equal(
            library
              .snapshot()
              .history.find((entry) => entry.url === base + '/imported-history')
              .visitCount,
            7,
            'reimport does not inflate visits',
          );
        } else if (scenario === 'library') {
          assert.equal(
            library
              .snapshot()
              .history.find((item) => item.url === base + '/page')?.visitCount,
            1,
            'native navigation must record one visit, independent of renderer title updates',
          );
          assert.equal(
            await read(
              'Boolean(document.querySelector(\'button[aria-label="Bookmark page"]\'))',
            ),
            true,
            'browser chrome must expose bookmarking',
          );
          await click('button[aria-label="Bookmark page"]');
          await waitFor(
            () =>
              read(
                'Boolean(document.querySelector(\'input[aria-label="Bookmark name"]\'))',
              ),
            'bookmark editor must open',
          );
          await waitFor(
            () => !view.getVisible(),
            'bookmark editor must not be covered by native content',
          );
          await fill('input[aria-label="Bookmark name"]', 'My reading list');
          await click('button[data-save-bookmark]');
          await waitFor(
            () => library.snapshot().bookmarks[0]?.title === 'My reading list',
            'bookmark must persist',
          );
          await click('button[aria-label="Bookmarks"]');
          await waitFor(
            () =>
              readNode(
                '[role=menu][aria-label="Bookmarks"]',
                '?.textContent.includes("My reading list")',
              ),
            'the bookmarks button lists saved pages',
          );
          await waitFor(
            () => !view.getVisible(),
            'the bookmarks list must not be covered by native content',
          );
          await click('[data-browser-all-bookmarks]');
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-library]")?.textContent.includes("My reading list")',
              ),
            'bookmark manager shows saved pages',
          );
          await click('button[aria-label="Close library"]');
          await click('button[aria-label="Go to new tab"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'home shows the local new-tab page',
          );
          await waitFor(
            () => !view.getVisible(),
            'new-tab page keeps the native view hidden',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-browser-new-tab]").textContent.includes("My reading list")',
            ),
            true,
            'new tab includes bookmarks',
          );
          await click('button[aria-label="History"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-library]"))'),
            'history manager opens',
          );
          assert.equal(
            await read(
              'document.querySelector("[data-browser-library]").textContent.includes("Browser fixture")',
            ),
            true,
            'history displays loaded page titles',
          );
          assert.equal(
            JSON.parse(readFileSync(libraryPath, 'utf8')).bookmarks[0].title,
            'My reading list',
            'library changes are durable',
          );

          await read(
            'Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Clear history").click()',
          );
          await waitFor(
            () => read('Boolean(document.querySelector("[role=alert]"))'),
            'history clear asks for confirmation',
          );
          await read('document.querySelector("[role=alert] button").click()');
          await waitFor(
            () => library.snapshot().history.length === 0,
            'confirmed clear removes browsing history',
          );
          assert.equal(
            library.snapshot().bookmarks.length,
            1,
            'clear keeps saved bookmarks',
          );
          await click('button[aria-label="Bookmarks"]');
          await click('[data-browser-all-bookmarks]');
          await waitFor(
            () =>
              read(
                `Boolean(document.querySelector('button[aria-label="Edit bookmark"]'))`,
              ),
            'bookmark manager exposes editing',
          );
          await click('button[aria-label="Edit bookmark"]');
          await waitFor(
            () => read('Boolean(document.querySelector("[role=dialog]"))'),
            'edit dialog opens',
          );
          await fill(
            'input[aria-label="Bookmark name"]',
            'Updated reading list',
          );
          await click('button[data-save-bookmark]');
          await waitFor(
            () =>
              library.snapshot().bookmarks[0]?.title === 'Updated reading list',
            'editing updates the same bookmark',
          );
          assert.equal(library.snapshot().bookmarks.length, 1);
          await waitFor(
            () => read('!document.querySelector("[role=dialog]")'),
            'saved editor closes',
          );
          await screenshot('bookmarks');
          await click('button[aria-label="Remove bookmark"]');
          await waitFor(
            () => library.snapshot().bookmarks.length === 0,
            'bookmark manager removes saved pages',
          );
        } else if (scenario === 'appearance') {
          await click('button[aria-label="Go to new tab"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'local new-tab page appears',
          );
          library.update({ type: 'clearHistory' });
          await read('window.fixtureSetMode("light")');
          await screenshot('new-tab-empty-light');
          await read('window.fixtureSetLanguage("zh-CN")');
          await waitFor(
            () =>
              read(
                'document.querySelector("[data-browser-new-tab]").textContent.includes("想去哪里")',
              ),
            'browser uses translated new-tab copy',
          );
          win.setSize(390, 720);
          await screenshot('new-tab-chinese-light');
          assert.equal(
            view.getVisible(),
            false,
            'light and language changes keep native blank content hidden',
          );
        } else if (scenario === 'preferences') {
          library.update({
            type: 'saveBookmark',
            url: base + '/child',
            title: 'Saved article',
          });
          const openMenu = async () => {
            await read(
              `document.querySelector('button[aria-label="Browser menu"]').dispatchEvent(new PointerEvent("pointerdown", {button:0,bubbles:true,cancelable:true}))`,
            );
            await waitFor(
              () => read('Boolean(document.querySelector("[role=menu]"))'),
              'browser menu opens',
            );
          };
          await openMenu();
          await read(
            `(() => { const s = document.querySelector('select[aria-label="Search engine"]');s.value="duckduckgo";s.dispatchEvent(new Event("change",{bubbles:true})); })()`,
          );
          await waitFor(
            () => library.snapshot().preferences.searchEngine === 'duckduckgo',
            'selected search engine is saved',
          );
          await read('window.browserFixture.setLibraryFailure(true)');
          await read(
            `(() => { const s = document.querySelector('select[aria-label="Search engine"]');s.value="bing";s.dispatchEvent(new Event("change",{bubbles:true})); })()`,
          );
          await waitFor(
            () => read('Boolean(document.querySelector("[role=alert]"))'),
            'failed preferences show a recoverable error',
          );
          await read('window.browserFixture.setLibraryFailure(false)');
          await read('document.querySelector("[role=alert] button").click()');
          await waitFor(
            () => library.snapshot().preferences.searchEngine === 'bing',
            'retry applies the failed preference',
          );
          await click('button[aria-label="Go to new tab"]');
          await waitFor(
            () =>
              read('Boolean(document.querySelector("[data-browser-new-tab]"))'),
            'new-tab search is available',
          );
          await fill('input[aria-label="Search the web"]', 'browser design');
          await read(
            'document.querySelector("[data-browser-new-tab] form").requestSubmit()',
          );
          await waitFor(
            () =>
              manager.get('fixture-browser').url ===
              'https://duckduckgo.com/?q=browser%20design',
            'new-tab search uses the selected engine',
          );
        } else if (scenario === 'address') {
          for (const [input, want] of [
            [
              `localhost:${port}/page?tab=preview&mode=1#section`,
              `http://localhost:${port}/page?tab=preview&mode=1#section`,
            ],
            [`127.0.0.1:${port}/page`, `${base}/page`],
            [
              'example.com/path?tab=preview&mode=1',
              'https://example.com/path?tab=preview&mode=1',
            ],
          ]) {
            const previous = navigations.length;
            await fill('input[placeholder="Search or enter URL"]', input);
            await read(
              `document.querySelector(${JSON.stringify('input[placeholder="Search or enter URL"]')}).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`,
            );
            await waitFor(
              () => navigations.length > previous,
              'omnibox must navigate',
            );
            assert.equal(navigations.at(-1), want);
          }
          await manager.navigate({
            browserId: 'fixture-browser',
            url: `localhost:${port}/page`,
          });
          assert.equal(
            page.getURL(),
            `http://localhost:${port}/page`,
            'native entry point must normalize local addresses',
          );
          await manager.navigate({
            browserId: 'fixture-browser',
            url: 'about:blank',
          });
          assert.equal(
            manager.get('fixture-browser').url,
            'about:blank',
            'native entry point must preserve absolute browser URLs',
          );
        } else if (scenario === 'navigation') {
          await page.executeJavaScript(
            'document.querySelector("iframe").contentWindow.location.hash = "inside"',
          );
          await waitFor(
            () =>
              page.executeJavaScript(
                'document.querySelector("iframe").contentWindow.location.hash === "#inside"',
              ),
            'iframe must navigate',
          );
          assert.equal(
            manager.get('fixture-browser').url,
            base + '/page',
            'iframe cannot replace the main address',
          );
          await page.executeJavaScript('location.hash = "top"');
          await waitFor(
            () => manager.get('fixture-browser').url === base + '/page#top',
            'top-level same-document navigation must update address',
          );
        } else if (scenario === 'find') {
          page.emit(
            'before-input-event',
            { preventDefault() {} },
            {
              type: 'keyDown',
              key: 'f',
              alt: false,
              shift: false,
              meta: true,
              control: true,
            },
          );
          await waitFor(
            () =>
              read(
                'Boolean(document.querySelector(\'input[placeholder="Find in page"]\'))',
              ),
            'native find shortcut opens the find row',
          );
          await fill('input[placeholder="Find in page"]', 'needle');
          await waitFor(
            () => manager.get('fixture-browser').findMatches?.matches === 3,
            'find must count matches',
          );
          assert.equal(
            manager.get('fixture-browser').findMatches.activeMatchOrdinal,
            1,
          );
          await click('button[title="Next match"]');
          await waitFor(
            () =>
              manager.get('fixture-browser').findMatches?.activeMatchOrdinal ===
              2,
            'next must advance rather than restart',
          );
          await click('button[title="Previous match"]');
          await waitFor(
            () =>
              manager.get('fixture-browser').findMatches?.activeMatchOrdinal ===
              1,
            'previous must return to the first match',
          );
          await fill('input[placeholder="Find in page"]', 'native');
          await waitFor(
            () => manager.get('fixture-browser').findMatches?.matches === 1,
            'changed find text must recompute',
          );
        } else if (scenario === 'context-menu') {
          let shownMenu;
          const buildFromTemplate = Menu.buildFromTemplate;
          Menu.buildFromTemplate = function (template) {
            shownMenu = buildFromTemplate.call(this, template);
            // Inspect the real native menu without opening a blocking OS popup.
            shownMenu.popup = () => {};
            return shownMenu;
          };
          await page.executeJavaScript(
            'const input = document.querySelector("#editable"); input.focus(); input.setSelectionRange(0, 6);',
          );
          // The CI host has no OS focus. Inject at Electron's event boundary while
          // keeping the actual WebContents, manager, menu library and native Menu.
          page.emit(
            'context-menu',
            {},
            {
              x: 10,
              y: 10,
              isEditable: true,
              selectionText: await page.executeJavaScript(
                '(() => { const input = document.querySelector("#editable"); return input.value.slice(input.selectionStart, input.selectionEnd); })()',
              ),
              linkURL: '',
              linkText: '',
              srcURL: '',
              mediaType: 'none',
              misspelledWord: '',
              dictionarySuggestions: [],
              editFlags: {
                canCut: true,
                canCopy: true,
                canPaste: true,
                canSelectAll: true,
              },
            },
          );
          assert.ok(
            shownMenu,
            'native context-menu event must create a menu for the embedded page',
          );
          const copy = shownMenu.items.find(
            (item) => item.id === 'copy' || item.role === 'copy',
          );
          assert.ok(copy?.enabled, 'selected page text must be copyable');
          const cut = shownMenu.items.find((item) => item.id === 'cut');
          assert.ok(
            cut?.enabled,
            'an editable page selection must be cuttable',
          );
          const selectAll = shownMenu.items.find(
            (item) => item.id === 'selectAll',
          );
          assert.ok(
            selectAll,
            'embedded page menu must offer Select All on every platform',
          );
          selectAll.click(selectAll);
          await waitFor(
            () =>
              page.executeJavaScript(
                '(() => { const input = document.querySelector("#editable"); return input.selectionEnd - input.selectionStart === input.value.length; })()',
              ),
            'Select All must target the native page, not the app renderer',
          );
          manager.destroyAll();
          await waitFor(
            () => page.isDestroyed(),
            'closing a page must destroy its WebContents',
          );
          assert.equal(
            page.listenerCount('context-menu'),
            0,
            'closing a page must dispose its menu listener',
          );
        } else if (scenario === 'error') {
          await manager.navigate({
            browserId: 'fixture-browser',
            url: base + '/retry',
          });
          await waitFor(
            () => manager.get('fixture-browser').loadingState === 'failed',
            'fixture must fail navigation',
          );
          await waitFor(
            () => !view.getVisible(),
            'load error must be visible above the native page',
          );
          assert.equal(
            await read('!!document.querySelector("[role=alert]")'),
            true,
            'error must have accessible status',
          );
          failRetry = false;
          await read(
            'Array.from(document.querySelectorAll("[role=alert] button")).find(button => button.textContent === "Retry").click()',
          );
          await waitFor(
            () =>
              manager.get('fixture-browser').loadingState === 'idle' &&
              !manager.get('fixture-browser').error &&
              view.getVisible(),
            'retry must recover the native page',
          );
          assert.equal(page.getURL(), base + '/retry');
        }
      }
      assert.deepEqual(
        rendererErrors,
        [],
        'browser UI must not throw renderer errors',
      );
      console.log('browser journey passed:', scenario);
    } finally {
      manager.destroyAll();
      server.closeAllConnections();
      server.close();
    }
    // Let Electron close the host window and drain native teardown. Explicitly
    // destroying the focused window first races pending AppKit callbacks.
    app.quit();
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
