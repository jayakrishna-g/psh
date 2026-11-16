import { lazy, memo, Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { PetMotion } from "./pet-model";
import { CodexSpritePet } from './CodexSpritePet';

const AnimatedPet = lazy(() => import("./AnimatedPet"));
const still = new URL("./assets/zodling.svg", import.meta.url).href;
const workingStill = new URL("./assets/zodling-working.svg", import.meta.url).href;
const waitingStill = new URL("./assets/zodling-waiting.svg", import.meta.url).href;
export type PetArtProps = {
  motion: PetMotion;
  direction?: 1 | -1;
  paused?: boolean;
  reducedMotion?: boolean;
  petKey?: string;
};
export function PetStill({ motion = "idle" }: { motion?: PetMotion }) {
  const src = motion === "working" ? workingStill : motion === "waiting" ? waitingStill : still;
  return <img src={src} alt="" draggable={false} className="zodling-art" />;
}

export const PetArt = memo(function PetArt({
  reducedMotion = false,
  petKey = 'zodling',
  ...props
}: PetArtProps) {
  const fallback = <PetStill motion={props.motion} />;
  if (petKey !== 'zodling') return <ErrorBoundary fallback={fallback} resetKeys={[petKey]}>
    <CodexSpritePet petKey={petKey} reducedMotion={reducedMotion} {...props} />
  </ErrorBoundary>;
  if (reducedMotion) return fallback;
  // Decorative animation failure must never take down the app.
  return (
    <ErrorBoundary fallback={fallback}>
      <Suspense fallback={fallback}>
        <AnimatedPet {...props} />
      </Suspense>
    </ErrorBoundary>
  );
});
