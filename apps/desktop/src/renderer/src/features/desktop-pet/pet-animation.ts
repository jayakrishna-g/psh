import segments from "./assets/segments.json";
import type { PetMotion } from "./pet-model";

export function petAnimationSegments(
  previous: PetMotion | null,
  motion: PetMotion,
): [number, number][] {
  const clips: (keyof typeof segments)[] = [];
  // Initial render, an interrupted transition, and dragging go straight to the
  // requested pose. Never leave the interaction waiting for a queued exit.
  if (
    previous &&
    previous !== motion &&
    previous !== "held" &&
    motion !== "held"
  ) {
    if (previous === "sleep" || previous === "working" || previous === "waiting")
      clips.push(`${previous}-out`);
    if (motion === "sleep" || motion === "working" || motion === "waiting") clips.push(`${motion}-in`);
  }
  clips.push(motion);
  return clips.map((clip) => [segments[clip][0], segments[clip][1]]);
}
