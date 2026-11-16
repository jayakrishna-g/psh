import type {
  AppShotCapture,
  AppShotPermissionActionResult,
  AppShotResult,
  AppShotSource,
} from '../../../shared/app-shot-types.js';

const LIST_THUMBNAIL_SIZE = { width: 360, height: 240 } as const;
const CAPTURE_THUMBNAIL_SIZE = { width: 4096, height: 4096 } as const;
const MAX_SOURCE_COUNT = 64;
const MAX_SOURCE_ID_LENGTH = 512;
const MAX_SOURCE_TITLE_LENGTH = 240;
const MAX_CAPTURE_BYTES = 50 * 1024 * 1024;

type ThumbnailSize = {
  width: number;
  height: number;
};

export type AppShotNativeImage = {
  isEmpty: () => boolean;
  toDataURL: () => string;
  toPNG: () => Uint8Array;
  getSize: () => ThumbnailSize;
};

export type AppShotDesktopSource = {
  id: string;
  name: string;
  thumbnail: AppShotNativeImage;
  appIcon: AppShotNativeImage | null;
};

export type AppShotGetSourcesOptions = {
  types: ['window'];
  thumbnailSize: ThumbnailSize;
  fetchWindowIcons: boolean;
};

export type AppShotServiceDependencies = {
  platform: NodeJS.Platform;
  environment?: Partial<Pick<NodeJS.ProcessEnv, 'WAYLAND_DISPLAY' | 'XDG_SESSION_TYPE'>>;
  getSources: (
    options: AppShotGetSourcesOptions,
  ) => Promise<readonly AppShotDesktopSource[]>;
  getOwnSourceIds: () => readonly string[];
  getScreenAccessStatus?: () => string;
  openScreenRecordingSettings?: () => Promise<void>;
  now?: () => Date;
  logger?: { warn: (message: string, metadata?: unknown) => void };
};

function isWaylandSession(
  platform: NodeJS.Platform,
  environment: Partial<Pick<NodeJS.ProcessEnv, 'WAYLAND_DISPLAY' | 'XDG_SESSION_TYPE'>>,
): boolean {
  if (platform !== 'linux') return false;
  return environment.XDG_SESSION_TYPE?.toLowerCase() === 'wayland'
    || Boolean(environment.WAYLAND_DISPLAY);
}

function isBlockedScreenAccess(status: string | undefined): boolean {
  return status === 'denied' || status === 'restricted';
}

function sourceTitle(name: string): string {
  return name.trim().slice(0, MAX_SOURCE_TITLE_LENGTH);
}

function imageDataUrl(image: AppShotNativeImage | null): string | null {
  if (!image || image.isEmpty()) return null;
  return image.toDataURL();
}

function appShotFileName(now: Date): string {
  return `appshot-${now.toISOString().replace(/[:.]/g, '-')}.png`;
}

function topLevelWindowId(sourceId: string): string | null {
  return /^window:([^:]+):[^:]+$/.exec(sourceId)?.[1] ?? null;
}

export class AppShotService {
  private portalPending = false;
  private readonly environment: Partial<Pick<NodeJS.ProcessEnv, 'WAYLAND_DISPLAY' | 'XDG_SESSION_TYPE'>>;
  private readonly now: () => Date;

  constructor(private readonly dependencies: AppShotServiceDependencies) {
    this.environment = dependencies.environment ?? process.env;
    this.now = dependencies.now ?? (() => new Date());
  }

  async openPicker(): Promise<AppShotResult> {
    if (this.screenAccessBlocked()) return { status: 'permission-required' };

    try {
      if (isWaylandSession(this.dependencies.platform, this.environment)) {
        // Electron cannot cancel an already open portal. Do not open a second
        // chooser (or hand its old selection to a new invocation/account).
        if (this.portalPending) return { status: 'cancelled' };
        this.portalPending = true;
        try {
          const selected = await this.dependencies.getSources({
            types: ['window'],
            thumbnailSize: CAPTURE_THUMBNAIL_SIZE,
            fetchWindowIcons: false,
          });
          const source = this.capturableSources(selected)[0];
          if (!source) return { status: 'cancelled' };
          return this.capture(source);
        } finally {
          this.portalPending = false;
        }
      }

      const sources = await this.dependencies.getSources({
        types: ['window'],
        thumbnailSize: LIST_THUMBNAIL_SIZE,
        fetchWindowIcons: true,
      });
      return {
        status: 'sources',
        sources: this.capturableSources(sources)
          .slice(0, MAX_SOURCE_COUNT)
          .map((source) => this.toPickerSource(source)),
      };
    } catch (error) {
      return this.captureError(error);
    }
  }

  async captureSource(sourceId: string): Promise<AppShotResult> {
    if (!this.validSourceId(sourceId) || this.isOwnSource(sourceId)) {
      return { status: 'failed', code: 'source-unavailable' };
    }
    if (this.screenAccessBlocked()) return { status: 'permission-required' };

    try {
      const sources = await this.dependencies.getSources({
        types: ['window'],
        thumbnailSize: CAPTURE_THUMBNAIL_SIZE,
        fetchWindowIcons: false,
      });
      const source = this.capturableSources(sources).find((candidate) => candidate.id === sourceId);
      if (!source) return { status: 'failed', code: 'source-unavailable' };
      return this.capture(source);
    } catch (error) {
      return this.captureError(error);
    }
  }

  async openScreenRecordingSettings(): Promise<AppShotPermissionActionResult> {
    if (this.dependencies.platform !== 'darwin'
      || !this.dependencies.openScreenRecordingSettings) {
      return { status: 'unsupported' };
    }
    try {
      await this.dependencies.openScreenRecordingSettings();
      return { status: 'opened' };
    } catch (error) {
      this.dependencies.logger?.warn('[app-shot] failed to open Screen Recording settings', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: 'failed' };
    }
  }

  private toPickerSource(source: AppShotDesktopSource): AppShotSource {
    return {
      id: source.id,
      title: sourceTitle(source.name),
      previewDataUrl: imageDataUrl(source.thumbnail),
      appIconDataUrl: imageDataUrl(source.appIcon),
    };
  }

  private capture(source: AppShotDesktopSource): AppShotResult {
    if (source.thumbnail.isEmpty()) {
      return { status: 'failed', code: 'source-unavailable' };
    }
    const bytes = source.thumbnail.toPNG();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CAPTURE_BYTES) {
      return { status: 'failed', code: 'capture-failed' };
    }
    const size = source.thumbnail.getSize();
    const capture: AppShotCapture = {
      bytes: new Uint8Array(bytes),
      fileName: appShotFileName(this.now()),
      width: size.width,
      height: size.height,
    };
    return { status: 'captured', capture };
  }

  private capturableSources(sources: readonly AppShotDesktopSource[]): AppShotDesktopSource[] {
    return sources.filter((source) => this.validSourceId(source.id) && !this.isOwnSource(source.id));
  }

  private validSourceId(sourceId: string): boolean {
    return sourceId.length > 0
      && sourceId.length <= MAX_SOURCE_ID_LENGTH
      && /^window:[^:]+:[^:]+$/.test(sourceId);
  }

  private isOwnSource(sourceId: string): boolean {
    const candidateWindowId = topLevelWindowId(sourceId);
    if (!candidateWindowId) return false;
    return this.dependencies.getOwnSourceIds().some(
      (ownSourceId) => topLevelWindowId(ownSourceId) === candidateWindowId,
    );
  }

  private screenAccessBlocked(): boolean {
    if (this.dependencies.platform !== 'darwin') return false;
    return isBlockedScreenAccess(this.dependencies.getScreenAccessStatus?.());
  }

  private captureError(error: unknown): AppShotResult {
    if (this.screenAccessBlocked()) return { status: 'permission-required' };
    this.dependencies.logger?.warn('[app-shot] capture failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'failed', code: 'capture-failed' };
  }
}

export const APP_SHOT_TEST_CONSTANTS = {
  LIST_THUMBNAIL_SIZE,
  CAPTURE_THUMBNAIL_SIZE,
  MAX_SOURCE_COUNT,
};
