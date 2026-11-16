import type { WarningHandlerWithDefault } from 'rollup';

/** Browser renderers cannot resolve packages from node_modules at runtime. */
export const onRendererWarning: WarningHandlerWithDefault = (warning, warn) => {
  // Vite normally only warns for unresolved CommonJS proxy imports. Leaving
  // those external emits bare imports that fail in a packaged browser window.
  if (warning.code === 'UNRESOLVED_IMPORT') {
    throw new Error(`Unresolved renderer import: ${warning.message}`);
  }
  warn(warning);
};
