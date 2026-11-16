import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';

import type { PromptSuggestion } from '../suggestions.js';
import { splitWithCaret, isCaretVisible } from './composer-caret.js';

const CARET_BLINK_MS = 530;

/**
 * Blink state for the composer caret: toggles every half-second, and resets
 * to visible whenever the caret moves or the text changes so typing always
 * shows the insertion point immediately.
 */
function useCaretBlink(cursor: number, value: string): boolean {
	const [tick, setTick] = useState(0);
	// Resetting the blink phase belongs to the render that sees the new cursor
	// or text, not to an effect: an effect would paint the stale phase first and
	// then cascade a second render. Comparing against the previous inputs during
	// render (React's documented "adjust state when props change" pattern) resets
	// it in the same pass, so typing always shows the insertion point.
	const [previous, setPrevious] = useState({ cursor, value });
	if (previous.cursor !== cursor || previous.value !== value) {
		setPrevious({ cursor, value });
		setTick(0);
	}

	useEffect(() => {
		const timer = setInterval(() => {
			setTick((current) => current + 1);
		}, CARET_BLINK_MS);
		return () => {
			clearInterval(timer);
		};
	}, []);

	return isCaretVisible(tick);
}

export type StatusBarInfo = {
	workspace: string;
	model: string;
	context?: {
		label: string;
		tone: 'muted' | 'warning' | 'danger';
	};
};

export type TerminalSize = {
	columns?: number;
	rows?: number;
};

export type ComposerLayout = {
	columns: number;
	rows: number;
	compact: boolean;
	contentWidth: number;
	inputMaxLines: number;
	suggestionLimit: number;
	labelWidth: number;
	descriptionWidth: number;
	statusDirection: 'row' | 'column';
	showSuggestionHelp: boolean;
};

export type RuntimeRequestPanel =
	| {
		kind: 'approval';
		title: string;
		items: string[];
		footer: string;
	}
	| {
		kind: 'question';
		title: string;
		questions: Array<{
			question: string;
			options?: string[];
			recommended?: string | null;
		}>;
		footer: string;
	}
	| {
		kind: 'elicitation';
		title: string;
		message: string;
		source?: string | null;
		url?: string | null;
		footer: string;
	};

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

export function buildComposerLayout(terminalSize?: TerminalSize | null): ComposerLayout {
	const columns = clamp(Math.floor(terminalSize?.columns ?? 80), 40, 240);
	const rows = clamp(Math.floor(terminalSize?.rows ?? 24), 12, 80);
	const compact = columns < 72 || rows < 20;
	const contentWidth = Math.max(20, columns - 6);
	const inputMaxLines = Math.max(2, Math.min(compact ? 3 : 7, Math.floor(rows / 4)));
	const suggestionLimit = Math.max(3, Math.min(compact ? 5 : 16, Math.floor(rows / 3)));
	const labelWidth = compact
		? clamp(Math.floor(columns * 0.46), 14, 28)
		: clamp(Math.floor(columns * 0.32), 18, 36);
	const descriptionWidth = Math.max(0, contentWidth - labelWidth - 8);

	return {
		columns,
		rows,
		compact,
		contentWidth,
		inputMaxLines,
		suggestionLimit,
		labelWidth,
		descriptionWidth,
		statusDirection: columns < 92 ? 'column' : 'row',
		showSuggestionHelp: columns >= 72,
	};
}

export function suggestionSectionTitle(input: string, suggestions: PromptSuggestion[]): string {
	if (suggestions.some((suggestion) => suggestion.kind === 'file') || /(?:^|\s)@[^\s@]*$/.test(input)) {
		return 'Files';
	}
	if (input.startsWith('/model')) {
		return 'Models';
	}
	if (input.startsWith('/mode')) {
		return 'Modes';
	}
	if (input.startsWith('/tool')) {
		return 'Tools';
	}
	if (suggestions.length > 0 && suggestions.every((suggestion) => suggestion.kind === 'skill')) {
		return 'Skills';
	}
	if (suggestions.some((suggestion) => suggestion.kind === 'skill')) {
		return 'Commands and Skills';
	}
	return 'Commands';
}

function clipText(value: string, maxWidth: number): string {
	if (maxWidth <= 0) {
		return '';
	}
	if (value.length <= maxWidth) {
		return value;
	}
	if (maxWidth <= 3) {
		return value.slice(0, maxWidth);
	}
	return `${value.slice(0, maxWidth - 3)}...`;
}

function padText(value: string, width: number): string {
	return clipText(value, width).padEnd(Math.max(0, width), ' ');
}

function suggestionWindow(
	suggestions: PromptSuggestion[],
	selectedSuggestionIndex: number,
	limit: number,
): { start: number; visible: PromptSuggestion[]; hiddenBefore: number; hiddenAfter: number } {
	if (suggestions.length <= limit) {
		return { start: 0, visible: suggestions, hiddenBefore: 0, hiddenAfter: 0 };
	}
	const safeIndex = clamp(selectedSuggestionIndex, 0, suggestions.length - 1);
	const halfWindow = Math.floor(limit / 2);
	const start = clamp(safeIndex - halfWindow, 0, suggestions.length - limit);
	const visible = suggestions.slice(start, start + limit);
	return {
		start,
		visible,
		hiddenBefore: start,
		hiddenAfter: Math.max(0, suggestions.length - start - visible.length),
	};
}

function StatusItem({
	label,
	value,
	color = 'white',
	width,
}: {
	label: string;
	value: string;
	color?: string;
	width: number;
}) {
	return (
		<Box marginRight={1}>
			<Text color="gray" dimColor>{label} </Text>
			<Text color={color} wrap="truncate-end">{clipText(value, width)}</Text>
		</Box>
	);
}

function RuntimeRequestPane({ request }: { request: RuntimeRequestPanel }) {
	const borderColor = request.kind === 'approval' ? 'yellow' : 'cyan';
	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={borderColor}
			paddingLeft={1}
			paddingRight={1}
			marginBottom={1}
		>
			<Text color={borderColor} bold>{request.title}</Text>
			{request.kind === 'question' ? (
				<Box flexDirection="column" marginTop={1}>
					{request.questions.map((question, index) => (
						<Box key={`${question.question}-${String(index)}`} flexDirection="column" marginBottom={1}>
							<Text wrap="wrap">
								<Text color="cyan">{`${String(index + 1)}. `}</Text>
								{question.question}
							</Text>
							{question.options && question.options.length > 0 ? (
								<Box flexDirection="column" marginLeft={3}>
									{question.options.map((option) => (
										<Text key={option} color={option === question.recommended ? 'green' : 'gray'} wrap="wrap">
											{option === question.recommended ? '* ' : '- '}
											{option}
											{option === question.recommended ? ' (recommended)' : ''}
										</Text>
									))}
								</Box>
							) : null}
						</Box>
					))}
				</Box>
			) : request.kind === 'elicitation' ? (
				<Box flexDirection="column" marginTop={1}>
					{request.source ? <Text color="gray">from {request.source}</Text> : null}
					<Text wrap="wrap">{request.message}</Text>
					{request.url ? <Text color="blueBright" wrap="wrap">{request.url}</Text> : null}
				</Box>
			) : (
				<Box flexDirection="column" marginTop={1}>
					{request.items.map((item) => (
						<Text key={item} wrap="wrap">- {item}</Text>
					))}
				</Box>
			)}
			<Text color="gray" dimColor wrap="wrap">{request.footer}</Text>
		</Box>
	);
}

export function ComposerPane({
	value,
	cursor,
	isBusy,
	suggestions,
	selectedSuggestionIndex,
	statusBar,
	requestPanel,
	terminalSize,
}: {
	value: string;
	/** Caret position as a code point index into `value`. */
	cursor: number;
	isBusy: boolean;
	suggestions: PromptSuggestion[];
	selectedSuggestionIndex: number;
	statusBar: StatusBarInfo;
	requestPanel?: RuntimeRequestPanel | null;
	terminalSize?: TerminalSize;
}) {
	const layout = buildComposerLayout(terminalSize);
	const caretLines = splitWithCaret(value, cursor).slice(-layout.inputMaxLines);
	const hiddenLineCount = value.split('\n').length - caretLines.length;
	const caretVisible = useCaretBlink(cursor, value);
	const placeholder = isBusy ? 'Streaming... Ctrl+X to cancel' : 'Type a message, / for skills, @ for files';
	const contextColor =
		statusBar.context?.tone === 'danger'
			? 'red'
			: statusBar.context?.tone === 'warning'
				? 'yellow'
				: 'gray';
	const windowedSuggestions = suggestionWindow(suggestions, selectedSuggestionIndex, layout.suggestionLimit);
	const statusItemCount = statusBar.context ? 3 : 2;
	const statusValueWidth = Math.max(8, Math.floor(layout.contentWidth / statusItemCount) - 10);

	return (
		<Box flexDirection="column">
			{requestPanel ? <RuntimeRequestPane request={requestPanel} /> : null}

			{/* Hint line above input */}
			<Box justifyContent="flex-end">
				<Text color="gray" dimColor>
					{isBusy
						? 'Ctrl+X to cancel'
						: layout.compact
							? '/ skills | @ files'
							: '/ lists commands and skills | @ attaches workspace files'}
				</Text>
			</Box>

			{/* Input box */}
			<Box
				flexDirection="column"
				borderStyle="single"
				borderColor="gray"
				paddingLeft={1}
				paddingRight={1}
			>
				{hiddenLineCount > 0 ? (
					<Text color="gray" dimColor>
						{`  ... ${String(hiddenLineCount)} earlier line${hiddenLineCount === 1 ? '' : 's'}`}
					</Text>
				) : null}
				{caretLines.map((line, index) => {
					const originalIndex = hiddenLineCount + index;
					const prefix = originalIndex === 0 ? '> ' : '  ';
					return (
						<Text key={`p-${String(originalIndex)}`} wrap="truncate-end">
							<Text color="white">{prefix}{line.before}</Text>
							{line.hasCaret ? (
								caretVisible ? <Text color="white">|</Text> : <Text> </Text>
							) : null}
							<Text color="white">{line.after}</Text>
							{line.showPlaceholder ? (
								<Text color="gray">{clipText(placeholder, layout.contentWidth)}</Text>
							) : null}
						</Text>
					);
				})}
			</Box>

			{/* Suggestions dropdown */}
			{suggestions.length > 0 ? (
				<Box flexDirection="column" borderStyle="single" borderColor="cyan" paddingLeft={1} paddingRight={1} marginTop={1}>
					<Box justifyContent="space-between">
						<Text color="cyan" bold>
							{suggestionSectionTitle(value, suggestions)}
						</Text>
						<Text color="gray" dimColor>
							{layout.showSuggestionHelp
								? `Up/Down select | Enter apply | Tab complete | ${String(suggestions.length)} total`
								: `${String(suggestions.length)} total`}
						</Text>
					</Box>
					{windowedSuggestions.hiddenBefore > 0 ? (
						<Text color="gray" dimColor>
							{`  ... ${String(windowedSuggestions.hiddenBefore)} above`}
						</Text>
					) : null}
					{windowedSuggestions.visible.map((suggestion, index) => {
						const absoluteIndex = windowedSuggestions.start + index;
						const selected = absoluteIndex === selectedSuggestionIndex;
						const marker = selected ? '> ' : '  ';
						const label = padText(suggestion.label, layout.labelWidth);
						const description = suggestion.description && !layout.compact
							? `  ${clipText(suggestion.description, layout.descriptionWidth)}`
							: '';
						return (
							<Box
								key={`${suggestion.value}-${String(index)}`}
								flexDirection="row"
							>
								<Text
									color={selected ? 'black' : 'cyan'}
									backgroundColor={selected ? 'cyan' : undefined}
									bold={selected}
									wrap="truncate-end"
								>
									{clipText(`${marker}${label}${description}`, layout.contentWidth)}
								</Text>
							</Box>
						);
					})}
					{windowedSuggestions.hiddenAfter > 0 ? (
						<Text color="gray" dimColor>
							{`  ... ${String(windowedSuggestions.hiddenAfter)} more`}
						</Text>
					) : null}
				</Box>
			) : null}

			{/* Status bar below input */}
			<Box
				flexDirection={layout.statusDirection}
				justifyContent={layout.statusDirection === 'row' ? 'space-between' : undefined}
			>
				<StatusItem label="workspace" value={statusBar.workspace} width={statusValueWidth} />
				{statusBar.context ? (
					<StatusItem label="context" value={statusBar.context.label} color={contextColor} width={statusValueWidth} />
				) : null}
				<StatusItem label="mode" value={statusBar.model} width={statusValueWidth} />
			</Box>
		</Box>
	);
}
