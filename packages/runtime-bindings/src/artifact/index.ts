/** Pages the artifact sandbox runs for module-based artifacts (`react`, `slides`, `poster`), and element annotation in them. */

export { REACT_ARTIFACT_PACKAGES, bareImports, reactArtifactImportMap } from './module-page.js';
export { reactArtifactDocument } from './react-document.js';
export { SLIDE_HEIGHT, SLIDE_WIDTH, slidesArtifactDocument } from './slides-document.js';
export { DEFAULT_POSTER_SIZE, POSTER_SIZES, posterArtifactDocument } from './poster-document.js';
export type { ArtifactBackdrop, ArtifactPageOptions } from './module-page.js';
export { ARTIFACT_STATUS_MESSAGE, parseArtifactStatus, type ArtifactStatus } from './status.js';
export { inlineArtifactAssets, isArtifactAssetPath, type ArtifactAssetUrls } from './assets.js';
export { artifactPage } from './artifact-page.js';
export {
	ARTIFACT_MIN_FONT_PX,
	ARTIFACT_PROBE_SCRIPT,
	type ArtifactCapture,
	type ArtifactOutlineEntry,
	type ArtifactProbeInspection,
	type ArtifactProbeOptions,
	type ArtifactProbeSize,
	type ArtifactProbeState,
	type ArtifactRenderIssue,
} from './capture.js';
export {
	ANNOTATE_MESSAGES,
	annotateAgentScript,
	parseArtifactElementPick,
	withAnnotateAgent,
	type ArtifactElementPick,
	type ArtifactElementSource,
} from './annotate-agent.js';
