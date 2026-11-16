import { spawnSync } from 'node:child_process';
import process from 'node:process';

export function copyToClipboard(value: string): boolean {
	const payload = value.trim();
	if (!payload) {
		return false;
	}

	if (process.platform === 'darwin') {
		return runClipboardCommand('pbcopy', [], payload);
	}
	if (process.platform === 'win32') {
		return runClipboardCommand('clip', [], payload);
	}
	return runClipboardCommand('xclip', ['-selection', 'clipboard'], payload) || runClipboardCommand('xsel', ['--clipboard', '--input'], payload);
}

function runClipboardCommand(command: string, args: string[], payload: string): boolean {
	try {
		const result = spawnSync(command, args, {
			input: payload,
			encoding: 'utf-8',
		});
		return result.status === 0;
	} catch {
		return false;
	}
}
