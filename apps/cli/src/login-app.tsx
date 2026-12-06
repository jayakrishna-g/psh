import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';

import { fetchLoginUrl, fetchWhoami, openExternalUrl } from './api.js';
import type { AuthUser, UiLine } from './types.js';

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => {
		setTimeout(resolveDelay, ms);
	});
}

export function LoginApp({
	runtimeUrl,
	runtimeError,
}: {
	runtimeUrl: string | null;
	runtimeError: string | null;
}) {
	const { exit } = useApp();
	const lineCounterRef = useRef(0);
	const [lines, setLines] = useState<UiLine[]>([
		{
			id: 'login-boot-0',
			kind: 'status',
			text: 'Connecting to the local runtime…',
		},
	]);
	const [user, setUser] = useState<AuthUser | null>(null);

	function addLine(kind: UiLine['kind'], text: string): void {
		const id = `login-${String(lineCounterRef.current)}`;
		lineCounterRef.current += 1;
		setLines((current) => [...current, { id, kind, text }]);
	}

	useInput((input, key) => {
		if (key.ctrl && input === 'c') {
			exit();
		}
	});

	useEffect(() => {
		if (!runtimeUrl) {
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				let existingUser: AuthUser | null = null;
				try {
					existingUser = await fetchWhoami(runtimeUrl);
				} catch {
					existingUser = null;
				}
				if (existingUser) {
					if (!cancelled) {
						setUser(existingUser);
						addLine(
							'status',
							`Already signed in as ${existingUser.name || existingUser.username || existingUser.id || 'user'}.`,
						);
					}
					return;
				}

				const authUrl = await fetchLoginUrl(runtimeUrl);
				const opened = await openExternalUrl(authUrl);
				if (!cancelled) {
					addLine(
						'status',
						opened ? 'Opened your browser for sign-in.' : 'Could not open a browser automatically.',
					);
					addLine('status', authUrl);
				}

				for (let attempt = 0; attempt < 60; attempt += 1) {
					const authenticatedUser = await fetchWhoami(runtimeUrl);
					if (authenticatedUser) {
						if (!cancelled) {
							setUser(authenticatedUser);
							addLine(
								'status',
								`Signed in as ${authenticatedUser.name || authenticatedUser.username || authenticatedUser.id || 'user'}.`,
							);
						}
						return;
					}
					await delay(1000);
				}

				if (!cancelled) {
					addLine('status', 'Still waiting for the login callback. Try again if needed.');
				}
			} catch (error) {
				if (!cancelled) {
					addLine('error', error instanceof Error ? error.message : String(error));
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [runtimeUrl]);

	const footer = runtimeError
		? `runtime error: ${runtimeError}`
		: user
			? 'login complete | press ctrl+c to quit'
			: 'waiting for login...';

	return (
		<Box flexDirection="column">
			<Box borderStyle="round" flexDirection="column" paddingX={1} paddingY={1}>
				<Text color="cyanBright">Cairnly CLI Login</Text>
				<Text color="gray">{footer}</Text>
			</Box>
			<Box flexDirection="column" marginTop={1}>
				{lines.map((line) => (
					<Text key={line.id} color={line.kind === 'error' ? 'red' : 'gray'}>
						{line.text}
					</Text>
				))}
			</Box>
			{user ? (
				<Box marginTop={1} flexDirection="column">
					<Text color="green">Signed in as {user.name || user.username || user.id || 'user'}</Text>
					{user.email ? <Text color="gray">{user.email}</Text> : null}
				</Box>
			) : null}
		</Box>
	);
}
