import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

export function openPromptInExternalEditor(
	initialValue: string,
	setRawMode?: (value: boolean) => void,
): { ok: true; value: string } | { ok: false; error: string } {
	const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
	const dir = mkdtempSync(join(tmpdir(), 'cairnly-cli-'));
	const filePath = join(dir, 'prompt.md');
	writeFileSync(filePath, initialValue, 'utf-8');

	try {
		setRawMode?.(false);
		const result = spawnSync(editor, [filePath], { stdio: 'inherit' });
		if (result.error) {
			return { ok: false, error: result.error.message };
		}
		if ((result.status ?? 1) !== 0) {
			return { ok: false, error: `${editor} exited with code ${String(result.status ?? 1)}.` };
		}
		return { ok: true, value: readFileSync(filePath, 'utf-8') };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		setRawMode?.(true);
	}
}
