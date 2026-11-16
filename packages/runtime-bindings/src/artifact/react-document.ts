/**
 * React artifacts: one JSX/TSX module whose default export is a component,
 * mounted full-page under an error boundary (see `module-page.ts`).
 */

import { modulePage, type ArtifactPageOptions } from './module-page.js';

export { REACT_ARTIFACT_PACKAGES, bareImports, reactArtifactImportMap } from './module-page.js';

/** A complete HTML document that compiles and mounts the component in `source`. */
export function reactArtifactDocument(source: string, title = 'Artifact', options: ArtifactPageOptions = {}): string {
	return modulePage({
		...options,
		source,
		title,
		mount: `
  const App = module.default;
  if (typeof App !== 'function' && !(App && typeof App === 'object')) {
    throw new Error('A React artifact must export a component as its default export.');
  }
  createRoot(root).render(React.createElement(Boundary, null, React.createElement(App)));
`,
	});
}
