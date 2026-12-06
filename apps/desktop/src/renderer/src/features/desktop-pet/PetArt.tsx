import { memo } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { PetMotion } from "./pet-model";
import { CodexSpritePet } from './CodexSpritePet';

export type PetArtProps = {
  motion: PetMotion;
  direction?: 1 | -1;
  paused?: boolean;
  reducedMotion?: boolean;
  petKey?: string;
};

export const PetArt = memo(function PetArt({ petKey, ...props }: PetArtProps) {
  if (!petKey) return null;
  // Decorative art failing to load must never take down the app.
  return <ErrorBoundary fallback={null} resetKeys={[petKey]}>
    <CodexSpritePet petKey={petKey} {...props} />
  </ErrorBoundary>;
});
