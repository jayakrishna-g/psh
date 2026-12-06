import process from 'node:process';

import type { AuthUser } from 'cairnly-runtime-bindings';
import { variant } from 'cairnly-runtime-bindings/node';

import { fetchWhoami, isRuntimeError } from './api.js';

export function notLoggedInMessage(cliCommand = variant.cliCommand || 'cairnly'): string {
	return `Not logged in. Run \`${cliCommand} login\` to sign in.`;
}

export const NOT_LOGGED_IN_MESSAGE = notLoggedInMessage();

type AuthGuardDependencies = {
	fetchUser?: (runtimeUrl: string) => Promise<AuthUser | null>;
	stderr?: (chunk: string) => void;
};

export async function requireAuthenticated(
	runtimeUrl: string,
	dependencies: AuthGuardDependencies = {},
): Promise<AuthUser | null> {
	const fetchUser = dependencies.fetchUser ?? fetchWhoami;
	const stderr = dependencies.stderr ?? ((chunk: string) => process.stderr.write(chunk));
	let user: AuthUser | null;
	try {
		user = await fetchUser(runtimeUrl);
	} catch (error) {
		if (!isRuntimeError(error) || error.status < 500) {
			throw error;
		}
		user = null;
	}
	if (!user) {
		stderr(`${NOT_LOGGED_IN_MESSAGE}\n`);
		return null;
	}
	return user;
}
