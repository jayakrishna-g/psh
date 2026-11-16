import type { PetMotion } from './pet-model';
import type { CodexPetAsset } from '@shared/codex-pet-types';

/** Standard Codex v1/v2 rows. V2 adds look-direction rows after these. */
export function codexPetFrame(motion: PetMotion, tick: number, still: boolean, direction: 1 | -1 = 1): { row: number; column: number } {
  const row = motion === 'walk' && direction === -1 ? 2
    : { idle: 0, walk: 1, curious: 3, celebrate: 4, sleep: 6, working: 7, waiting: 6, held: 0 }[motion];
  // Codex reserves the remaining cells of short rows; cycling through them
  // would briefly make a pet disappear.
  const columns = { idle: 6, walk: 8, curious: 4, celebrate: 5, sleep: 6, working: 6, waiting: 6, held: 1 }[motion];
  return { row, column: still ? 0 : Math.max(0, Math.floor(tick)) % columns };
}

const animationNames: Record<PetMotion, string[]> = {
  idle: ['idle'], walk: ['running-right', 'move_right'], curious: ['waving', 'wave'],
  celebrate: ['jumping', 'bounce'], sleep: ['waiting'], working: ['running'], waiting: ['waiting'], held: ['idle'],
};
const defaultDurations: Record<PetMotion, number[]> = {
  idle: [1680, 660, 660, 840, 840, 1920],
  walk: [120, 120, 120, 120, 120, 120, 120, 220],
  curious: [140, 140, 140, 280],
  celebrate: [140, 140, 140, 140, 280],
  sleep: [150, 150, 150, 150, 150, 260],
  working: [120, 120, 120, 120, 120, 220],
  waiting: [150, 150, 150, 150, 150, 260],
  held: [1000],
};

export function codexPetPlayback(motion: PetMotion, tick: number, still: boolean,
  asset: Pick<CodexPetAsset, 'frame' | 'animations'>, direction: 1 | -1 = 1): { row: number; column: number; intervalMs: number } {
  const names = motion === 'walk' && direction === -1 ? ['running-left', 'move_left'] : animationNames[motion];
  const custom = names.map((name) => asset.animations[name]).find(Boolean);
  if (!custom) {
    const standard = codexPetFrame(motion, tick, still, direction);
    const intervalMs = defaultDurations[motion][standard.column];
    return standard.row < asset.frame.rows
      ? { row: standard.row, column: standard.column % asset.frame.columns, intervalMs }
      : { row: 0, column: 0, intervalMs };
  }
  const index = still ? 0 : custom.loop
    ? Math.max(0, Math.floor(tick)) % custom.frames.length
    : Math.min(Math.max(0, Math.floor(tick)), custom.frames.length - 1);
  const frame = custom.frames[index];
  return { row: Math.floor(frame / asset.frame.columns), column: frame % asset.frame.columns,
    intervalMs: !custom.loop && tick >= custom.frames.length - 1 ? Infinity : 1000 / custom.fps };
}
