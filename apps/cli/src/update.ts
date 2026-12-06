import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  variant,
} from 'cairnly-runtime-bindings/node';

const require = createRequire(import.meta.url);

function currentCliVersion(): string {
  if (bundledCli()) return appVersion();
  try {
    return String(require('../package.json').version || '0.0.0');
  } catch {
    return process.env.CAIRNLY_CLIENT_VERSION || '0.0.0';
  }
}

// Bundled-CLI mode: the standalone build marks its entry with
// `process.env.CAIRNLY_BUNDLED_CLI = '1'` (see cli/build.mjs --standalone). In that
// mode the CLI version/identity ride the desktop app bundle, and updates are
// app-owned — npm self-update would install a SECOND, possibly older CLI.
function bundledCli(): boolean {
  return process.env.CAIRNLY_BUNDLED_CLI === '1';
}

function appVersion(): string {
  return process.env.CAIRNLY_CLIENT_VERSION || process.env.CAIRNLY_APP_VERSION || '0.0.0';
}

function packageName(): string {
  try {
    return String(require('../package.json').name || 'cairnly-cli');
  } catch {
    return 'cairnly-cli';
  }
}

function npmRegistry(): string {
  return (
    process.env.CAIRNLY_NPM_REGISTRY_URL ||
    process.env.NPM_REGISTRY_URL ||
    'https://registry.npmjs.org/'
  );
}

/**
 * Startup failures that mean "this CLI's pinned runtime is not what is
 * published", as opposed to an unrelated local fault (port in use, a corrupt
 * install, a missing prerequisite). Only the first kind is worth blaming on a
 * stale CLI, so the two are reported differently.
 */
const VERSION_RELATED_FAILURES = [
	/is for runtime .* but .* is required/i,
	/runtime manifest .*does not match/i,
	/has an unsupported schema/i,
	/runtime manifest download failed/i,
	/runtime manifest is not valid JSON/i,
	/runtime manifest has no entry for/i,
];

export function runtimeFailureLooksVersionRelated(runtimeError: string): boolean {
	return VERSION_RELATED_FAILURES.some((pattern) => pattern.test(runtimeError));
}

export type StartupFailureHintOptions = {
	runtimeError: string;
	cliVersion: string;
	bundled: boolean;
};

/**
 * What to print when the runtime could not be started.
 *
 * The CLI and the Desktop app ship separately and each pins its own runtime
 * version, so a CLI left behind by an app upgrade fails to start against
 * manifests published for the newer app. The CLI cannot make itself current,
 * so the only useful thing it can do is name the version it is stuck on and
 * the command that fixes it. Called only on the failure path — a healthy start
 * says nothing.
 *
 * The advice is `cairnly update` and never a raw npm command: the registry's
 * `latest` tag is not the activated release, so pointing a user at it could
 * install a version nobody activated. `cairnly update` resolves the feed instead.
 */
export function runtimeStartupFailureHint(options: StartupFailureHintOptions): string[] {
	const runtimeError = options.runtimeError.trim();
	if (!runtimeError) return [];

	const lines = [
		options.bundled
			? `This CLI is bundled with the Cairnly app (version ${options.cliVersion}).`
			: `This CLI is version ${options.cliVersion}.`,
	];

	if (runtimeFailureLooksVersionRelated(runtimeError)) {
		lines.push(
			'The runtime it needs is not the one published for this release — '
			+ 'this usually means the CLI is older than the Cairnly app installed alongside it.',
		);
	}

	lines.push(
		options.bundled
			? 'Update the Cairnly app to get a matching runtime.'
			: 'Run `cairnly update` to move this CLI to the currently released version.',
	);
	return lines;
}

/** True when this process is running from the repo's `src/` tree, not an install. */
export function isSourceTreeRun(moduleDir: string): boolean {
	return /[\\/]src[\\/]?$/.test(moduleDir.replace(/[\\/]+$/, ''));
}

export type StartupFailureHintSink = { write: (chunk: string) => unknown };

// ---------------------------------------------------------------------------
// Channel -> npm dist-tag
// ---------------------------------------------------------------------------

/** The updater channel this CLI follows, as the Marketplace track name. */
export function feedTrackFor(channel: string): string {
	return channel === 'latest' ? 'stable' : channel;
}

/**
 * The npm dist-tag that carries this channel's activated CLI version.
 *
 * Admin moves this tag when a desktop build is activated, so following it is
 * what keeps an install on the version the packaged app just became. `latest`
 * maps to `stable` because activation maintains `stable`, not the release
 * pipeline's `latest` pointer.
 */
export function distTagForChannel(channel: string): string {
	return feedTrackFor(channel);
}

/**
 * Print the startup-failure hint, if any, to the given sink.
 *
 * `runtimeError` is null on a successful start, in which case nothing is
 * written: a healthy CLI run must stay quiet. A dev-source run is exempt — it
 * runs the runtime straight out of the repo, so release advice would be wrong.
 */
export function writeStartupFailureHint(
	runtimeError: string | null,
	sink: StartupFailureHintSink,
	identity?: CliUpdateIdentity & { devSourceRun?: boolean },
): void {
	if (!runtimeError) return;
	if (identity?.devSourceRun) return;
	const lines = runtimeStartupFailureHint({
		runtimeError,
		cliVersion: identity?.cliVersion ?? currentCliVersion(),
		bundled: identity?.bundled ?? bundledCli(),
	});
	if (lines.length === 0) return;
	sink.write(`${lines.join('\n')}\n`);
}

export type CliUpdateIdentity = {
	cliVersion: string;
	bundled: boolean;
	packageName: string;
	registry: string;
	/** True when running from the repo's source tree rather than an install. */
	devSourceRun?: boolean;
};

async function runNpm(args: string[]): Promise<number> {
	const { spawn } = await import('node:child_process');
	return await new Promise<number>((resolvePromise, reject) => {
		const child = spawn('npm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
		child.on('error', reject);
		child.on('close', (code) => resolvePromise(code ?? 1));
	});
}

export type CliUpdateRunner = { run: (args: string[]) => Promise<number> };

/**
 * Install the CLI version this channel's dist-tag currently points at.
 *
 * The registry tag is the single source of truth: Admin sets it from the
 * activated desktop build, so following it can never request a version that
 * does not exist — the failure mode that made version pinning fragile for
 * prerelease channels.
 *
 * Returns whether an install actually ran. A bundled CLI is app-owned: npm
 * would drop a SECOND copy on PATH that shadows the app's, so it refuses.
 */
export async function performDistTagUpdate(
	identity: CliUpdateIdentity,
	channel: string,
	deps: CliUpdateRunner,
): Promise<boolean> {
	if (identity.bundled) {
		throw new Error(
			'This CLI is bundled with the Cairnly app, so npm must not replace it. '
			+ 'Update the Cairnly app; the bundled CLI follows it.',
		);
	}
	if (identity.devSourceRun) {
		throw new Error(
			'This CLI is running from a source tree, so its version is the build placeholder, not a release. '
			+ 'Run `cairnly update` from an installed CLI.',
		);
	}

	const tag = distTagForChannel(channel);
	const code = await deps.run([
		'install', '-g', `${identity.packageName}@${tag}`,
		'--registry', identity.registry,
	]);
	if (code !== 0) {
		throw new Error(
			`npm install -g ${identity.packageName}@${tag} failed (exited ${code}).`,
		);
	}
	return true;
}

/**
 * `cairnly update`: make this CLI the version the channel's dist-tag names.
 *
 * Admin moves that tag when a desktop build is activated, so this keeps the
 * CLI and the runtime it starts pointed at one release. There is no version
 * comparison any more: the tag IS the decision, and matching it is the whole
 * contract.
 */
export async function runUpdate(_runtimeUrl: string): Promise<void> {
	const current = currentCliVersion();
	const moduleDir = fileURLToPath(new URL('.', import.meta.url));
	if (bundledCli()) {
		process.stderr.write(`Current Cairnly CLI version: ${current}\n`);
		process.stderr.write('This CLI is bundled with the Cairnly app. Update the Cairnly app and the bundled CLI follows.\n');
		return;
	}

	const channel = variant.electronUpdateChannel;
	const tag = distTagForChannel(channel);
	process.stderr.write(
		`Installing the Cairnly CLI version activated for the ${tag} channel (current: ${current}).\n`,
	);

	const installed = await performDistTagUpdate(
		{
			cliVersion: current,
			bundled: false,
			packageName: packageName(),
			registry: npmRegistry(),
			devSourceRun: isSourceTreeRun(moduleDir),
		},
		channel,
		{ run: runNpm },
	);
	if (installed) {
		process.stderr.write(
			`Updated Cairnly CLI from the ${tag} tag. Restart any running \`cairnly\` session to use it.\n`,
		);
	}
}

export async function notifyIfUpdateAvailable(_runtimeUrl: string): Promise<void> {
  // No background feed polling in the CLI. `cairnly update` prints the npm-owned
  // update command, keeping release plumbing out of the runtime path.
}
