import {
	DEFAULT_RUNTIME_MODE_ID,
	LEGACY_AUTO_RUNTIME_MODE_ID,
} from 'cairnly-runtime-bindings/composer-modes';

export type RunOutputFormat = 'text' | 'markdown' | 'json';

export type RunCommandOptions = {
	prompt: string;
	mode: string | null;
	llmId: string | null;
	toolIds: string[];
	scope: 'workspace' | 'global';
	chatId: string | null;
	json: boolean;
	output: RunOutputFormat;
};

export type RuntimeSubcommand =
	| 'status'
	| 'start'
	| 'stop'
	| 'restart';

export type RuntimeCommandOptions = {
	subcommand: RuntimeSubcommand;
	userId: string | null;
	json: boolean;
};

export type EntryCommand =
	| { kind: 'chat'; chatId: string | null }
	| { kind: 'login' }
	| { kind: 'update' }
	| { kind: 'version' }
	| { kind: 'open'; path: string }
	| { kind: 'runtime'; options: RuntimeCommandOptions }
	| { kind: 'run'; options: RunCommandOptions };

const DEFAULT_RUN_OPTIONS: Omit<RunCommandOptions, 'prompt'> = {
	mode: null,
	llmId: null,
	toolIds: [],
	scope: 'workspace',
	chatId: null,
	json: false,
	output: 'text',
};

function takeValue(argv: string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (!value || value.startsWith('--')) {
		throw new Error(`Missing value for ${flag}.`);
	}
	return value;
}

function normalizeModeFlag(value: string): string {
	const normalized = value.trim();
	const lower = normalized.toLowerCase();
	if (lower === 'default' || lower === LEGACY_AUTO_RUNTIME_MODE_ID) {
		return DEFAULT_RUNTIME_MODE_ID;
	}
	return normalized;
}

function parseRuntimeCommand(argv: string[]): EntryCommand {
	const [subcommandToken, ...rest] = argv;
	const subcommand = subcommandToken as RuntimeSubcommand | undefined;
	const allowedSubcommands: RuntimeSubcommand[] = [
		'status',
		'start',
		'stop',
		'restart',
	];
	if (!subcommand || !allowedSubcommands.includes(subcommand)) {
		throw new Error(
			"Usage: cairnly runtime <status|start|stop|restart> [--user-id USER_ID] [--json]",
		);
	}

	const supportsUserId = subcommand === 'status' || subcommand === 'start' || subcommand === 'stop' || subcommand === 'restart';
	const supportsJson = subcommand === 'status';
	const options: RuntimeCommandOptions = {
		subcommand,
		userId: null,
		json: false,
	};

	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index] ?? '';
		if (token === '--user-id') {
			if (!supportsUserId) {
				throw new Error(`'${subcommand}' does not accept --user-id.`);
			}
			options.userId = takeValue(rest, index, token);
			index += 1;
			continue;
		}
		if (token === '--json') {
			if (!supportsJson) {
				throw new Error(`'${subcommand}' does not accept --json.`);
			}
			options.json = true;
			continue;
		}
		if (token.startsWith('--')) {
			throw new Error(`Unknown flag '${token}'.`);
		}
		throw new Error(`Unexpected argument '${token}'.`);
	}

	return { kind: 'runtime', options };
}

export function parseEntryCommand(argv: string[]): EntryCommand {
	const [command = 'chat', ...rest] = argv;

	if (command === 'chat') {
		let chatId: string | null = null;
		for (let i = 0; i < rest.length; i += 1) {
			if (rest[i] === '--chat') {
				chatId = takeValue(rest, i, '--chat');
				break;
			}
		}
		return { kind: 'chat', chatId };
	}

	if (command === 'login') {
		return { kind: 'login' };
	}

	if (command === 'update') {
		return { kind: 'update' };
	}

	if (command === 'version' || command === '--version' || command === '-v') {
		return { kind: 'version' };
	}

	if (command === 'open') {
		if (rest.length !== 1 || !rest[0]?.trim()) {
			throw new Error('Usage: cairnly open <folder>');
		}
		return { kind: 'open', path: rest[0] };
	}

	if (command === 'runtime') {
		return parseRuntimeCommand(rest);
	}

	if (command !== 'run') {
		if (!command.startsWith('-') && rest.length === 0) {
			return { kind: 'open', path: command };
		}
		throw new Error(`Unknown command '${command}'. Use a folder path, 'open', 'chat', 'login', 'update', 'version', 'runtime', or 'run'.`);
	}

	let prompt = '';
	const options: RunCommandOptions = {
		prompt: '',
		mode: DEFAULT_RUN_OPTIONS.mode,
		llmId: DEFAULT_RUN_OPTIONS.llmId,
		toolIds: [],
		scope: DEFAULT_RUN_OPTIONS.scope,
		chatId: DEFAULT_RUN_OPTIONS.chatId,
		json: DEFAULT_RUN_OPTIONS.json,
		output: DEFAULT_RUN_OPTIONS.output,
	};

	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index] ?? '';
		if (token === '--mode') {
			options.mode = normalizeModeFlag(takeValue(rest, index, token));
			index += 1;
			continue;
		}
		if (token === '--model' || token === '--llm') {
			options.llmId = takeValue(rest, index, token);
			index += 1;
			continue;
		}
		if (token === '--tool') {
			options.toolIds.push(takeValue(rest, index, token));
			index += 1;
			continue;
		}
		if (token === '--scope') {
			const scope = takeValue(rest, index, token).toLowerCase();
			if (scope !== 'workspace' && scope !== 'global') {
				throw new Error(`Invalid --scope value '${scope}'. Use 'workspace' or 'global'.`);
			}
			options.scope = scope;
			index += 1;
			continue;
		}
		if (token === '--chat') {
			options.chatId = takeValue(rest, index, token);
			index += 1;
			continue;
		}
		if (token === '--json') {
			options.json = true;
			options.output = 'json';
			continue;
		}
		if (token === '--output') {
			const output = takeValue(rest, index, token).toLowerCase();
			if (output !== 'text' && output !== 'markdown' && output !== 'json') {
				throw new Error(`Invalid --output value '${output}'. Use 'text', 'markdown', or 'json'.`);
			}
			options.output = output;
			if (output === 'json') {
				options.json = true;
			}
			index += 1;
			continue;
		}
		if (token.startsWith('--')) {
			throw new Error(`Unknown flag '${token}'.`);
		}
		prompt = prompt ? `${prompt} ${token}` : token;
	}

	options.prompt = prompt.trim();
	if (!options.prompt) {
		throw new Error("Usage: cairnly run [--mode MODE] [--model MODEL] [--tool TOOL] [--scope workspace|global] [--chat CHAT_ID] [--json|--output text|markdown|json] '<prompt>'");
	}

	return { kind: 'run', options };
}
