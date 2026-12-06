import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import {
	buildWorkspaceDeepLink,
	workspaceProtocolScheme,
} from 'cairnly-runtime-bindings/node';

import { openExternalUrl } from './api.js';

export { buildWorkspaceDeepLink, workspaceProtocolScheme };

export async function resolveWorkspaceDirectory(
	requestedPath: string,
	workingDirectory = process.cwd(),
): Promise<string> {
	if (!requestedPath.trim()) throw new Error('A workspace folder is required.');
	const canonicalPath = await realpath(resolve(workingDirectory, requestedPath));
	const metadata = await stat(canonicalPath);
	if (!metadata.isDirectory()) {
		throw new Error(`Workspace path is not a directory: ${requestedPath}`);
	}
	return canonicalPath;
}

export async function openWorkspaceInDesktop(
	requestedPath: string,
	options: {
		scheme: string;
		workingDirectory?: string;
		openUrl?: (url: string) => Promise<boolean>;
	},
): Promise<string> {
	const workspacePath = await resolveWorkspaceDirectory(
		requestedPath,
		options.workingDirectory,
	);
	const deepLink = buildWorkspaceDeepLink(options.scheme, workspacePath);
	const opened = await (options.openUrl ?? openExternalUrl)(deepLink);
	if (!opened) {
		throw new Error(`Could not launch the Cairnly desktop app for ${workspacePath}.`);
	}
	return workspacePath;
}
