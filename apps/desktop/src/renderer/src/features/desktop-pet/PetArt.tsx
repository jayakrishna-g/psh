import { lazy, memo, Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { PetMotion } from "./pet-model";
import { CodexSpritePet } from './CodexSpritePet';

const AnimatedPet = lazy(() => import("./AnimatedPet"));
const still = new URL("./assets/cairnling.svg", import.meta.url).href;
const workingStill = new URL("./assets/cairnling-working.svg", import.meta.url).href;
const waitingStill = new URL("./assets/cairnling-waiting.svg", import.meta.url).href;
export type PetArtProps = {
  motion: PetMotion;
  direction?: 1 | -1;
  paused?: boolean;
  reducedMotion?: boolean;
  petKey?: string;
};
export function PetStill({ motion = "idle" }: { motion?: PetMotion }) {
  const src = motion === "working" ? workingStill : motion === "waiting" ? waitingStill : still;
  return <img src={src} alt="" draggable={false} className="cairnling-art" />;
}

export const PetArt = memo(function PetArt({
  reducedMotion = false,
  petKey = 'cairnling',
  ...props
}: PetArtProps) {
  const fallback = <PetStill motion={props.motion} />;
  if (petKey !== 'cairnling') return <ErrorBoundary fallback={fallback} resetKeys={[petKey]}>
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
