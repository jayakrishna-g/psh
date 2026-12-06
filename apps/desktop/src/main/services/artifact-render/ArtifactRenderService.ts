/**
 * Renders artifacts offscreen for the agent (see `render-artifact.ts`).
 *
 * Each render gets a hidden, offscreen-rendered window in its own in-memory
 * session. It loads the very sandbox page the Artifacts panel uses (same CSP,
 * same storage shim, opaque origin) and the artifact replaces it exactly as
 * the sandbox's render message would. The window can't navigate, open windows,
 * show dialogs or get permissions, and is destroyed when the render ends or
 * the agent's turn is cancelled. A couple of renders run at a time; the rest
 * wait their turn.
 */

import { createRequire } from 'node:module';
import type { BrowserWindow, Session, WebContents } from 'electron';

import artifactSandboxHtml from '../../../renderer/public/artifact-sandbox.html?raw';
import { throwIfAborted } from '../../../shared/async.js';
import {
  renderArtifact,
  type ArtifactRenderRequest,
  type ArtifactRenderResult,
  type ArtifactRenderSurface,
  type ArtifactScreenshot,
} from './render-artifact.js';

const require = createRequire(import.meta.url);

type ElectronRuntime = typeof import('electron');

const ARTIFACT_RENDER_PARTITION = 'cairnly-artifact-render';
const MAX_CONCURRENT_RENDERS = 2;
const MAX_CONSOLE_ERRORS = 20;

function loadElectron(): ElectronRuntime {
  return require('electron') as ElectronRuntime;
}

export class ArtifactRenderService {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private sessionConfigured = false;

  constructor(private readonly electron: ElectronRuntime = loadElectron()) {}

  async render(request: ArtifactRenderRequest, signal: AbortSignal): Promise<ArtifactRenderResult> {
    await this.acquire(signal);
    const surface = new OffscreenSurface(this.electron, this.renderSession());
    const onAbort = (): void => surface.close();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await renderArtifact(surface, request, signal);
    } catch (error) {
      // Closing the window on cancel fails whatever it was doing (a load, a
      // script); report the cancel, not that.
      if (signal.aborted) throw new Error('Operation cancelled.');
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      surface.close();
      this.release();
    }
  }

  private renderSession(): Session {
    const renderSession = this.electron.session.fromPartition(ARTIFACT_RENDER_PARTITION);
    if (!this.sessionConfigured) {
      renderSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      renderSession.setPermissionCheckHandler(() => false);
      this.sessionConfigured = true;
    }
    return renderSession;
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.running < MAX_CONCURRENT_RENDERS) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.waiting.indexOf(start);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new Error('Operation cancelled.'));
      };
      const start = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      this.waiting.push(start);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    this.running += 1;
  }

  private release(): void {
    this.running -= 1;
    this.waiting.shift()?.();
  }
}

class OffscreenSurface implements ArtifactRenderSurface {
  private window: BrowserWindow | null = null;
  private closed = false;
  private readonly errors: string[] = [];

  constructor(
    private readonly electron: ElectronRuntime,
    private readonly renderSession: Session,
  ) {}

  async open(width: number, height: number, background?: string): Promise<void> {
    const window = new this.electron.BrowserWindow({
      show: false,
      width,
      height,
      ...(background ? { backgroundColor: background } : {}),
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        offscreen: true,
        session: this.renderSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        disableDialogs: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    this.window = window;
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('console-message', ({ level, message }) => {
      if (level === 'error' && this.errors.length < MAX_CONSOLE_ERRORS) {
        this.errors.push(message.slice(0, 300));
      }
    });
    try {
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(artifactSandboxHtml)}`);
    } catch (error) {
      // Electron's message quotes the whole data URL; keep just the reason.
      const reason = error instanceof Error ? /^(\S+ \(-?\d+\))/.exec(error.message)?.[1] : undefined;
      throw new Error(`The artifact sandbox page did not load${reason ? ` (${reason})` : ''}.`);
    }
  }

  async write(html: string): Promise<void> {
    await this.contents().executeJavaScript(
      `document.open(); document.write(${JSON.stringify(html)}); document.close(); true`,
    );
  }

  async evaluate<T>(script: string): Promise<T> {
    return (await this.contents().executeJavaScript(script)) as T;
  }

  async resize(width: number, height: number): Promise<void> {
    this.live().setContentSize(width, height);
    // Wait for the page to see its new size before anything measures it.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const seen = await this.evaluate<[number, number]>('[window.innerWidth, window.innerHeight]');
      if (seen[0] === width && seen[1] === height) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async capture(maxEdge: number): Promise<ArtifactScreenshot> {
    // Two frames, so the last layout has been painted.
    await this.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const image = await this.contents().capturePage();
    const { width, height } = image.getSize();
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const scaled = scale < 1
      ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' })
      : image;
    const size = scaled.getSize();
    return {
      dataUrl: `data:image/jpeg;base64,${scaled.toJPEG(85).toString('base64')}`,
      width: size.width,
      height: size.height,
    };
  }

  consoleErrors(): string[] {
    return [...this.errors];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
  }

  private live(): BrowserWindow {
    if (this.closed || !this.window || this.window.isDestroyed()) throw new Error('Operation cancelled.');
    return this.window;
  }

  private contents(): WebContents {
    return this.live().webContents;
  }
}
