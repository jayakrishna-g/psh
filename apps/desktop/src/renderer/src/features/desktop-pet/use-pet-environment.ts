import { useEffect, useState } from "react";

export function usePetEnvironment(pauseWhenUnfocused = true) {
  const [environment, setEnvironment] = useState(() => ({
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    paused: document.hidden || (pauseWhenUnfocused && !document.hasFocus()),
  }));
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () =>
      setEnvironment({
        reducedMotion: media.matches,
        paused: document.hidden || (pauseWhenUnfocused && !document.hasFocus()),
      });
    update();
    media.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      media.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, [pauseWhenUnfocused]);
  return environment;
}
