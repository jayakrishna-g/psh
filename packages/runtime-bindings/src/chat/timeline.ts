/**
 * Timeline — converts a `StructuredMessage`'s `ContentPart[]` into ordered,
 * render-ready items for the conversation UI.
 *
 * The shape is intentionally scoped to the runtime client contract: no
 * annotations / artifacts, just `ContentPart` (text, reasoning, tool_call,
 * tool_result, elicitation).
 *
 * Key behaviors:
 * - Consecutive `text` parts are merged so streamed deltas don't render as
 *   separate blocks.
 * - Consecutive `reasoning` + `tool_call` items are grouped into a single
 *   `activity-group` so the UI can render them as one collapsible section.
 * - A completed `show_html` call becomes an `inline-html` item of its own
 *   (`inline-html.ts`); while it runs it is an ordinary step.
 * - `tool_result` parts are merged into their `tool_call` at the source
 *   (`StructuredMessageBuilder.addToolResult` live, `extractContentParts` and
 *   `snapshotAssistantParts` when hydrating). Any result that still arrives
 *   beside its call is paired here too, so it can never split an activity
 *   group. Only a result whose call is not in the message at all surfaces as
 *   a `tool-result-orphan`.
 */

import { parseInlineHtmlCall, type InlineHtml } from './inline-html.js';
import { pairToolResults, type ContentPart, type StructuredMessage } from './structured.js';

export type ToolCallItem = Extract<ContentPart, { type: 'tool_call' }>;
export type ElicitationItem = Extract<ContentPart, { type: 'elicitation' }>;
export type ToolResultItem = Extract<ContentPart, { type: 'tool_result' }>;
export type ImageItem = Extract<ContentPart, { type: 'image' }>;
export type ScratchRefItem = Extract<ContentPart, { type: 'scratch_ref' }>;

export type ActivityStep =
	| { kind: 'reasoning'; content: string }
	| { kind: 'tool-call'; item: ToolCallItem };

export type TimelineItem =
	| { kind: 'text'; content: string }
	| { kind: 'image'; part: ImageItem }
	| { kind: 'scratch-ref'; part: ScratchRefItem }
	| { kind: 'activity-group'; steps: ActivityStep[] }
	| { kind: 'elicitation'; part: ElicitationItem }
	/** A page `show_html` showed: its own item, out of the activity around it. */
	| ({ kind: 'inline-html' } & InlineHtml)
	| { kind: 'tool-result-orphan'; part: ToolResultItem };

export function buildTimeline(parts: ContentPart[]): TimelineItem[] {
	const out: TimelineItem[] = [];

	for (const part of pairToolResults(parts)) {
		const last = out[out.length - 1];

		if (part.type === 'text') {
			if (last && last.kind === 'text') {
				last.content += part.content;
			} else {
				out.push({ kind: 'text', content: part.content });
			}
			continue;
		}

		if (part.type === 'image') {
			out.push({ kind: 'image', part });
			continue;
		}

		if (part.type === 'scratch_ref') {
			out.push({ kind: 'scratch-ref', part });
			continue;
		}

		const inlineHtml = part.type === 'tool_call' ? parseInlineHtmlCall(part) : null;
		if (inlineHtml) {
			out.push({ kind: 'inline-html', ...inlineHtml });
			continue;
		}

		if (part.type === 'reasoning' || part.type === 'tool_call') {
			const step: ActivityStep =
				part.type === 'reasoning'
					? { kind: 'reasoning', content: part.content }
					: { kind: 'tool-call', item: part };

			if (last && last.kind === 'activity-group') {
				const lastStep = last.steps[last.steps.length - 1];
				if (
					step.kind === 'reasoning' &&
					lastStep &&
					lastStep.kind === 'reasoning'
				) {
					lastStep.content += step.content;
				} else {
					last.steps.push(step);
				}
			} else {
				out.push({ kind: 'activity-group', steps: [step] });
			}
			continue;
		}

		if (part.type === 'elicitation') {
			out.push({ kind: 'elicitation', part });
			continue;
		}

		if (part.type === 'tool_result') {
			out.push({ kind: 'tool-result-orphan', part });
			continue;
		}
	}

	return out;
}

/**
 * Convenience overload that takes a `StructuredMessage` so callers can also
 * key off message-level metadata (modelName, createdAt) when rendering.
 */
export function buildMessageTimeline(message: StructuredMessage): TimelineItem[] {
	return buildTimeline(message.contentParts);
}
