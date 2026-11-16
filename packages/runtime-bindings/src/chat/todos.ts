import type { Todo } from '../core/types.js';

const TODO_STATUSES = new Set<Todo['status']>([
	'pending',
	'in_progress',
	'completed',
	'blocked',
]);

export function normalizeTodos(value: unknown): Todo[] {
	if (!Array.isArray(value)) return [];
	const todos: Todo[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== 'object') continue;
		const item = raw as Record<string, unknown>;
		if (typeof item.id !== 'string') continue;
		if (typeof item.content !== 'string') continue;
		if (typeof item.active_form !== 'string') continue;
		if (typeof item.status !== 'string' || !TODO_STATUSES.has(item.status as Todo['status'])) continue;
		const parentId =
			typeof item.parent_id === 'string'
				? item.parent_id
				: item.parent_id === null
					? null
					: undefined;
		const dependsOn = Array.isArray(item.depends_on)
			? item.depends_on.filter((dep): dep is string => typeof dep === 'string')
			: [];
		todos.push({
			id: item.id,
			content: item.content,
			status: item.status as Todo['status'],
			active_form: item.active_form,
			parent_id: parentId,
			depends_on: dependsOn,
		});
	}
	return todos;
}
