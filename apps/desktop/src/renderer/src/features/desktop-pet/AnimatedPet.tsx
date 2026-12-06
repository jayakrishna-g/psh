import { useCallback, useEffect, useRef, useState } from "react";
import Lottie, { type LottieRefCurrentProps } from "lottie-react";
import animation from "./assets/cairnling.json";
import segments from "./assets/segments.json";
import { PetStill, type PetArtProps } from "./PetArt";
import { petAnimationSegments } from "./pet-animation";
import type { PetMotion } from "./pet-model";
const rendererSettings = {
  preserveAspectRatio: "xMidYMid meet",
  progressiveLoad: false,
};

export default function AnimatedPet({ motion, paused = false }: PetArtProps) {
  const player = useRef<LottieRefCurrentProps>(null);
  const [failed, setFailed] = useState(false);
  const previous = useRef<PetMotion | null>(null);
  const startSegment = useCallback(() => {
    const current = player.current;
    if (!current) return;
    if (previous.current !== motion) {
      const from = previous.current;
      // Native Lottie queues the one-shot clips, then loops the final segment.
      // force=true discards stale clips if a task/drag interrupts a transition.
      // lottie-react's methods already reference the live instance on mount;
      // its animationItem snapshot can remain undefined until its next render.
      const settled =
        from && current.animationItem?.firstFrame === segments[from][0];
      current.playSegments(
        petAnimationSegments(!paused && settled ? from : null, motion),
        true,
      );
      previous.current = motion;
      if (paused) current.goToAndStop(0, true);
    }
    // Preserve the current frame (and pending transition) on hide/show.
    if (paused) current.pause();
    else current.play();
  }, [motion, paused]);
  useEffect(startSegment, [startSegment]);
  if (failed) return <PetStill motion={motion} />;
  return (
    <Lottie
      lottieRef={player}
      animationData={animation}
      autoplay={false}
      loop
      onDOMLoaded={() => {
        previous.current = null;
        startSegment();
      }}
      onDataFailed={() => setFailed(true)}
      className="cairnling-art"
      aria-hidden="true"
      rendererSettings={rendererSettings}
    />
  );
}
