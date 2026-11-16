import { createHash, randomUUID } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type {
  BrowserImportData,
  BrowserImportPreview,
  BrowserImportProfile,
  BrowserImportSelection,
  BrowserImportSummary,
} from '../../../shared/browser-import-types.js';
import type { BrowserLibraryService } from './BrowserLibraryService.js';
import { parseBrowserExport } from './browser-import-parsers.js';
import { readBrowserDatabase } from './browser-import-database.js';

type Environment = {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};
type Profile = BrowserImportProfile & {
  path: string;
  kind: 'chromium' | 'firefox';
};
type Pending = { owner: number; expires: number; data: BrowserImportData };
const PREVIEW_TTL = 10 * 60 * 1000;
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

function selection(value: BrowserImportSelection): void {
  if (
    !value ||
    typeof value.bookmarks !== 'boolean' ||
    typeof value.history !== 'boolean' ||
    (!value.bookmarks && !value.history)
  )
    throw new Error('Select bookmarks, history, or both to import.');
}
async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
async function text(path: string, limit = MAX_EXPORT_BYTES): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit)
      throw new Error(
        'This export is too large. Choose a smaller file (up to 20 MB).',
      );
    const value = await handle.readFile('utf8');
    if (Buffer.byteLength(value) > limit)
      throw new Error('This export is too large. Choose a smaller file.');
    return value;
  } finally {
    await handle.close();
  }
}

/** Import input stays in main until the originating window confirms its preview. */
export class BrowserImportService {
  private readonly sources = new Map<string, Profile>();
  private readonly pending = new Map<string, Pending>();
  private readonly home: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  constructor(
    private readonly library: BrowserLibraryService,
    environment: Environment = {},
  ) {
    this.home = environment.home ?? homedir();
    this.platform = environment.platform ?? process.platform;
    this.env = environment.env ?? process.env;
    this.now = environment.now ?? Date.now;
  }

  async profiles(): Promise<BrowserImportProfile[]> {
    const mac = join(this.home, 'Library/Application Support');
    const local = this.env.LOCALAPPDATA ?? join(this.home, 'AppData/Local');
    const config = this.env.XDG_CONFIG_HOME ?? join(this.home, '.config');
    const roots = [
      ['Chrome', 'Google/Chrome', 'Google/Chrome/User Data', 'google-chrome'],
      ['Chromium', 'Chromium', 'Chromium/User Data', 'chromium'],
      ['Edge', 'Microsoft Edge', 'Microsoft/Edge/User Data', 'microsoft-edge'],
      [
        'Brave',
        'BraveSoftware/Brave-Browser',
        'BraveSoftware/Brave-Browser/User Data',
        'BraveSoftware/Brave-Browser',
      ],
    ];
    const profiles: Profile[] = [];
    const add = async (
      browser: string,
      name: string,
      path: string,
      kind: Profile['kind'],
    ) => {
      const bookmarks = await exists(
        join(path, kind === 'chromium' ? 'Bookmarks' : 'places.sqlite'),
      );
      const history = await exists(
        join(path, kind === 'chromium' ? 'History' : 'places.sqlite'),
      );
      if (!bookmarks && !history) return;
      profiles.push({
        id: createHash('sha256').update(`${browser}\0${path}`).digest('hex'),
        browser,
        name: name.slice(0, 200),
        bookmarks,
        history,
        path,
        kind,
      });
    };
    for (const [browser, darwin, windows, linux] of roots) {
      const root =
        this.platform === 'darwin'
          ? join(mac, darwin)
          : this.platform === 'win32'
            ? join(local, windows)
            : join(config, linux);
      const directories = await readdir(root, { withFileTypes: true }).catch(
        () => [],
      );
      let names: Record<string, { name?: string }> = {};
      try {
        names =
          JSON.parse(await text(join(root, 'Local State'), 4 * 1024 * 1024))
            .profile?.info_cache ?? {};
      } catch {
        /* Directory names remain usable without profile metadata. */
      }
      for (const entry of directories
        .filter(
          (entry) =>
            entry.isDirectory() &&
            (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)),
        )
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const name =
          typeof names[entry.name]?.name === 'string'
            ? names[entry.name].name!
            : entry.name;
        await add(browser, name, join(root, entry.name), 'chromium');
      }
    }
    const firefox =
      this.platform === 'darwin'
        ? join(mac, 'Firefox')
        : this.platform === 'win32'
          ? join(
              this.env.APPDATA ?? join(this.home, 'AppData/Roaming'),
              'Mozilla/Firefox',
            )
          : join(this.home, '.mozilla/firefox');
    const ini = await text(join(firefox, 'profiles.ini'), 1024 * 1024).catch(
      () => '',
    );
    let section: Record<string, string> | null = null;
    const registered: Record<string, string>[] = [];
    for (const line of ini.split(/\r?\n/)) {
      const heading = line.trim().match(/^\[(.+)\]$/);
      if (heading) {
        section = /^Profile\d+$/.test(heading[1]) ? {} : null;
        if (section) registered.push(section);
      } else if (section) {
        const index = line.indexOf('=');
        if (index > 0)
          section[line.slice(0, index).trim()] = line.slice(index + 1).trim();
      }
    }
    for (const profile of registered) {
      if (!profile.Path) continue;
      const path =
        profile.IsRelative === '0'
          ? resolve(profile.Path)
          : resolve(firefox, profile.Path);
      await add('Firefox', profile.Name || basename(path), path, 'firefox');
    }
    this.sources.clear();
    for (const profile of profiles) this.sources.set(profile.id, profile);
    return profiles.map(({ path: _path, kind: _kind, ...profile }) => profile);
  }

  async prepareProfile(
    owner: number,
    request: BrowserImportSelection & { profileId: string },
  ): Promise<BrowserImportPreview> {
    selection(request);
    const profile = this.sources.get(request.profileId);
    if (!profile)
      throw new Error(
        'This browser profile is no longer available. Refresh the profile list and try again.',
      );
    if (
      (request.bookmarks && !profile.bookmarks) ||
      (request.history && !profile.history)
    )
      throw new Error(
        'The selected data is not available in this browser profile.',
      );
    let data: BrowserImportData;
    if (profile.kind === 'firefox')
      data = await readBrowserDatabase(
        join(profile.path, 'places.sqlite'),
        request,
      );
    else {
      const bookmarks = request.bookmarks
        ? parseBrowserExport(
            await text(join(profile.path, 'Bookmarks')),
            'json',
          )
        : { bookmarks: [], history: [], skipped: 0 };
      const history = request.history
        ? await readBrowserDatabase(join(profile.path, 'History'), {
            bookmarks: false,
            history: true,
          })
        : { bookmarks: [], history: [], skipped: 0 };
      data = {
        bookmarks: bookmarks.bookmarks,
        history: history.history,
        skipped: bookmarks.skipped + history.skipped,
      };
    }
    return this.preview(owner, `${profile.browser} · ${profile.name}`, data);
  }

  async prepareFile(
    owner: number,
    path: string,
    choices: BrowserImportSelection,
  ): Promise<BrowserImportPreview> {
    selection(choices);
    const handle = await open(path, 'r');
    const header = Buffer.alloc(16);
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }
    let data: BrowserImportData;
    if (header.toString('ascii') === 'SQLite format 3\0')
      data = await readBrowserDatabase(path, choices);
    else {
      const content = await text(path);
      const start = content.replace(/^\ufeff/, '').trimStart();
      data = parseBrowserExport(
        content,
        start.startsWith('<') ? 'html' : /^[{\[]/.test(start) ? 'json' : 'csv',
        choices,
      );
    }
    return this.preview(owner, basename(path), data);
  }

  private preview(
    owner: number,
    source: string,
    data: BrowserImportData,
  ): BrowserImportPreview {
    for (const [token, pending] of this.pending)
      if (pending.expires <= this.now() || pending.owner === owner)
        this.pending.delete(token);
    const token = randomUUID();
    this.pending.set(token, { owner, expires: this.now() + PREVIEW_TTL, data });
    return {
      token,
      source,
      bookmarks: new Set(data.bookmarks.map((item) => item.url)).size,
      history: new Set(data.history.map((item) => item.url)).size,
      skipped: data.skipped,
    };
  }
  apply(owner: number, token: string): BrowserImportSummary {
    const pending = this.pending.get(token);
    if (!pending || pending.owner !== owner || pending.expires <= this.now())
      throw new Error(
        'This import preview has expired. Select the source again to make a new preview.',
      );
    const result = this.library.mergeImport(pending.data);
    this.pending.delete(token);
    return result;
  }
  cancel(owner: number, token: string): void {
    if (this.pending.get(token)?.owner === owner) this.pending.delete(token);
  }
  releaseOwner(owner: number): void {
    for (const [token, pending] of this.pending)
      if (pending.owner === owner) this.pending.delete(token);
  }
}
