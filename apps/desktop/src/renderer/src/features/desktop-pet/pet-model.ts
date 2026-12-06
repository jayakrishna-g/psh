import type { PetDisplayMode } from '@shared/desktop-pet-types';

export const PET_SIZE = 88;
export type Point = { x: number; y: number };
export type PetMotion =
  | "idle"
  | "walk"
  | "curious"
  | "working"
  | "waiting"
  | "sleep"
  | "celebrate"
  | "held";
export type DesktopPetPreference = {
  enabled: boolean;
  displayMode: PetDisplayMode;
  roaming: boolean;
  animations: boolean;
  petKey: string;
  position: Point;
};
/** No character chosen: Pet chat still opens, as a standalone panel. */
export const NO_PET = 'none';

/** The mascot shows only when it is switched on and a character is chosen. */
export function showsMascot(preference: Pick<DesktopPetPreference, 'enabled' | 'petKey'>): boolean {
  return preference.enabled && preference.petKey !== NO_PET;
}

// On, but out of the way: the Pet waits for its shortcut until someone
// chooses to keep it on the desktop.
export const DEFAULT_DESKTOP_PET: DesktopPetPreference = {
  enabled: true,
  displayMode: 'shortcut',
  roaming: true,
  animations: true,
  petKey: NO_PET,
  position: { x: 1, y: 1 },
};

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));

function validPetKey(value: unknown): value is string {
  if (value === NO_PET) return true;
  if (typeof value !== 'string') return false;
  if (/^imported:[0-9a-f]{20}$/.test(value)) return true;
  const match = /^(?:installed|avatar):(.+)$/.exec(value);
  if (!match) return false;
  try {
    const name = decodeURIComponent(match[1]);
    return encodeURIComponent(name) === match[1] && name.length > 0 && name.length <= 120
      && name.trim().length > 0 && name !== '.' && name !== '..'
      && !/[\\/<>:"|?*\u0000-\u001f\u007f]/.test(name);
  } catch { return false; }
}

export function normalizeDesktopPet(value: unknown): DesktopPetPreference {
  const parsed = (
    value && typeof value === "object" ? value : {}
  ) as Partial<DesktopPetPreference>;
  return {
    displayMode: parsed.displayMode === 'always' ? 'always' : 'shortcut',
    enabled:
      typeof parsed.enabled === "boolean"
        ? parsed.enabled
        : DEFAULT_DESKTOP_PET.enabled,
    roaming:
      typeof parsed.roaming === "boolean"
        ? parsed.roaming
        : DEFAULT_DESKTOP_PET.roaming,
    position: {
      x: clamp(finite(parsed.position?.x, 1), 1),
      y: clamp(finite(parsed.position?.y, 1), 1),
    },
    animations:
      typeof parsed.animations === "boolean" ? parsed.animations : true,
    petKey: validPetKey(parsed.petKey) ? parsed.petKey : NO_PET,
  };
}

export function hasWorkingChat(
  working: Record<string, boolean>,
  workspaceId?: string | null,
): boolean {
  // The detached companion is global. Explicit workspace/null callers retain
  // their scoped behavior; omitting the workspace includes background chats.
  if (workspaceId === undefined) return Object.values(working).some(Boolean);
  return (
    workspaceId !== null &&
    Object.entries(working).some(
      ([key, active]) => active && key.startsWith(`${workspaceId}\u001f`),
    )
  );
}

/** Preserve the position reference unless a move/reset was explicitly requested. */
export function patchDesktopPetPreference(
  current: DesktopPetPreference,
  patch: Partial<DesktopPetPreference>,
): DesktopPetPreference {
  const next = normalizeDesktopPet({ ...current, ...patch });
  if (patch.position === undefined) next.position = current.position;
  return next;
}

export type MotionContext = {
  roaming: boolean;
  working: boolean;
  waitingForInput: boolean;
  reducedMotion: boolean;
  paused: boolean;
  engaged: boolean;
};

/** Pure, time-driven movement. No timers, DOM, storage, or runtime calls. */
export class PetController {
  position: Point = { x: 0, y: 0 };
  bounds: Point = { x: 0, y: 0 };
  direction: 1 | -1 = -1;
  dragging = false;
  sleeping = false;
  private normalized: Point;
  private target: number | null = null;
  private previousTime: number;
  private lastInteraction: number;
  private nextWalk: number;
  private reaction: { motion: "celebrate" | "curious"; until: number } | null =
    null;

  constructor(position: Point, now: number) {
    this.normalized = normalizeDesktopPet({ position }).position;
    this.previousTime = this.lastInteraction = now;
    this.nextWalk = now + 14_000;
  }

  resize(width: number, height: number): void {
    this.bounds = {
      x: Math.max(0, width - PET_SIZE),
      y: Math.max(0, height - PET_SIZE),
    };
    this.position = {
      x: this.normalized.x * this.bounds.x,
      y: this.normalized.y * this.bounds.y,
    };
    this.target = null;
  }

  get savedPosition(): Point {
    return { ...this.normalized };
  }

  moveTo(position: Point, now: number): void {
    this.interact(now);
    this.position = {
      x: clamp(finite(position.x, this.position.x), this.bounds.x),
      y: clamp(finite(position.y, this.position.y), this.bounds.y),
    };
    this.normalized = {
      // Retain the preference when the window is too small to move on an axis.
      x: this.bounds.x ? this.position.x / this.bounds.x : this.normalized.x,
      y: this.bounds.y ? this.position.y / this.bounds.y : this.normalized.y,
    };
  }

  restore(position: Point, now: number): void {
    this.normalized = normalizeDesktopPet({ position }).position;
    this.moveTo(
      {
        x: this.normalized.x * this.bounds.x,
        y: this.normalized.y * this.bounds.y,
      },
      now,
    );
  }

  interact(now: number): void {
    this.lastInteraction = now;
    this.nextWalk = now + 14_000;
    this.target = null;
  }

  react(motion: "celebrate" | "curious", now: number): void {
    if (this.dragging) return;
    this.interact(now);
    this.sleeping = false;
    this.reaction = {
      motion,
      until: now + (motion === "celebrate" ? 1400 : 1500),
    };
  }

  setSleeping(value: boolean, now: number): void {
    this.interact(now);
    this.sleeping = value;
    this.reaction = null;
  }

  /** Only walking needs a per-frame position update; other poses use a deadline. */
  nextUpdateDelay(now: number, context: MotionContext): number {
    if (context.paused || context.reducedMotion || this.dragging)
      return Infinity;
    if (context.waitingForInput) return Infinity;
    if (this.reaction && now < this.reaction.until)
      return this.reaction.until - now;
    if (this.sleeping || context.working || context.engaged) return Infinity;
    const napAt = this.lastInteraction + 60_000;
    if (now >= napAt) return Infinity;
    if (this.target !== null) return 0;
    const walkAt =
      context.roaming && this.bounds.x > 24 ? this.nextWalk : Infinity;
    return Math.max(1, Math.min(napAt, walkAt) - now);
  }

  tick(now: number, context: MotionContext): PetMotion {
    const elapsed = clamp(now - this.previousTime, 50) / 1000;
    this.previousTime = now;
    if (this.dragging && !context.paused && !context.reducedMotion) {
      this.reaction = null;
      return "held";
    }
    // A task asking for attention must not be obscured by a greeting, a
    // completion from another task, roaming, or an idle nap.
    if (context.waitingForInput) {
      this.reaction = null;
      this.interact(now);
      return "waiting";
    }
    if (context.paused || context.reducedMotion) {
      this.target = null;
      this.nextWalk = now + 14_000;
      return this.sleeping ? "sleep" : context.working ? "working" : "idle";
    }
    if (this.reaction && now < this.reaction.until) return this.reaction.motion;
    this.reaction = null;
    if (this.sleeping) return "sleep";
    if (context.working) {
      this.interact(now);
      return "working";
    }
    if (context.engaged) this.interact(now);
    if (now - this.lastInteraction >= 60_000) {
      this.target = null;
      return "sleep";
    }
    if (!context.roaming || context.engaged) this.target = null;
    if (
      context.roaming &&
      !context.engaged &&
      this.target === null &&
      now >= this.nextWalk &&
      this.bounds.x > 24
    ) {
      const stride = Math.min(150, this.bounds.x * 0.45);
      if (
        this.position.x + stride * this.direction < 0 ||
        this.position.x + stride * this.direction > this.bounds.x
      ) {
        this.direction = this.direction === 1 ? -1 : 1;
      }
      this.target = clamp(
        this.position.x + stride * this.direction,
        this.bounds.x,
      );
    }
    if (this.target !== null) {
      const distance = this.target - this.position.x;
      const step = Math.min(Math.abs(distance), elapsed * 38);
      this.position.x += Math.sign(distance) * step;
      this.normalized.x = this.position.x / this.bounds.x;
      if (Math.abs(distance) <= step) {
        this.target = null;
        this.nextWalk = now + 16_000;
        return "idle";
      }
      return "walk";
    }
    return "idle";
  }
}
