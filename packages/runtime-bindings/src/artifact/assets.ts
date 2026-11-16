/**
 * An artifact's assets: the images and fonts in the `assets/` folder beside
 * its file, which it references by relative path the way a static site does
 * (`<img src="assets/logo.png">`, `url(./assets/hero.jpg)`,
 * `![Logo](assets/logo.png)`).
 *
 * The artifact sandbox has an opaque origin and loads nothing from disk, so a
 * host that shows an artifact passes its assets in as URLs (usually `data:`
 * URLs) and every literal reference to one is pointed at its URL before the
 * page is built. A reference built at runtime (`"assets/" + name`) is not
 * seen: artifacts name their assets in full.
 */

/** Assets by the path the artifact uses (`assets/logo.png`), each mapped to a URL the sandbox can load. */
export type ArtifactAssetUrls = Readonly<Record<string, string>>;

const ASSET_PATH = /^assets\/(?:[\w.-]+\/){0,3}[\w.-]+$/;

/** Whether `path` names an asset the way an artifact references one (`assets/…`, no `..`). */
export function isArtifactAssetPath(path: string): boolean {
	return ASSET_PATH.test(path) && !path.split('/').includes('..');
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `source` with each reference to one of `assets` (`assets/logo.png` or
 * `./assets/logo.png`, not part of a longer path) pointed at that asset's URL.
 */
export function inlineArtifactAssets(source: string, assets: ArtifactAssetUrls | undefined): string {
	const paths = Object.keys(assets ?? {})
		.filter(isArtifactAssetPath)
		// Longest first, so `assets/a.png.webp` wins over `assets/a.png`.
		.sort((a, b) => b.length - a.length);
	if (!assets || paths.length === 0) return source;
	const pattern = new RegExp(`(?<![\\w/.-])(?:\\./)?(${paths.map(escapeRegExp).join('|')})(?![\\w/.-])`, 'g');
	return source.replace(pattern, (_match, path: string) => assets[path] ?? path);
}
