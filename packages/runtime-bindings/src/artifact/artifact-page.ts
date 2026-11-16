/**
 * The page the artifact sandbox runs for each kind of code artifact. Markdown
 * kinds (`document`, `plan`) are not pages: clients render them as Markdown.
 */

import type { ArtifactKind } from '../core/types.js';
import { withAnnotateAgent } from './annotate-agent.js';
import { inlineArtifactAssets } from './assets.js';
import { appendToBody } from './html.js';
import type { ArtifactPageOptions } from './module-page.js';
import { posterArtifactDocument } from './poster-document.js';
import { reactArtifactDocument } from './react-document.js';
import { slidesArtifactDocument } from './slides-document.js';
import { HTML_STATUS_SCRIPT } from './status.js';

/**
 * The sandbox page for a code artifact; null for the Markdown kinds. With
 * `options.assets`, references to the artifact's assets point at their URLs.
 */
export function artifactPage(
	kind: ArtifactKind,
	source: string,
	title: string,
	options: ArtifactPageOptions = {},
): string | null {
	// An HTML artifact is its own page: no compile step, so no source lines to stamp.
	if (kind === 'html') {
		const content = inlineArtifactAssets(source, options.assets);
		const page = options.annotatable ? withAnnotateAgent(content) : content;
		return options.reportStatus ? appendToBody(page, HTML_STATUS_SCRIPT) : page;
	}
	if (kind === 'react') return reactArtifactDocument(source, title, options);
	if (kind === 'slides') return slidesArtifactDocument(source, title, options);
	if (kind === 'poster') return posterArtifactDocument(source, title, options);
	return null;
}
