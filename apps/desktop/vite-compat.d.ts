import type { BuildOptions } from 'vite';

// electron-vite 5 types its `build` options as extending vite 6's
// `BuildEnvironmentOptions`, but this workspace resolves vite 5, which has no
// such export. The missing base drops every vite build option (`outDir`,
// `rollupOptions`, ...) from electron-vite's config types. In vite 6 that
// interface is the per-environment slice of `BuildOptions`, so vite 5's
// `BuildOptions` is what it stands for here. Remove this once vite is >= 6.
declare module 'vite' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface BuildEnvironmentOptions extends BuildOptions {}
}
