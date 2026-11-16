/**
 * Shaping a CDP accessibility tree into the snapshot the agent sees.
 *
 * Its own module because it is pure data transformation with no Electron in it —
 * which keeps it directly testable, and the ordering below is worth testing.
 */

import { isRecord } from '../../../shared/object-guards.js';

type CdpAccessibilityProperty = {
  value?: unknown;
};

type CdpAccessibilityNode = {
  nodeId?: unknown;
  backendDOMNodeId?: unknown;
  role?: CdpAccessibilityProperty;
  name?: CdpAccessibilityProperty;
  value?: CdpAccessibilityProperty;
  ignored?: unknown;
};

export function simplifyAccessibilityNodes(
  result: unknown,
  maxNodes: number,
  filterRole?: string,
): Array<{
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
}> {
  const nodes = isRecord(result) && Array.isArray(result.nodes) ? result.nodes : [];
  const limit = Math.max(1, Math.min(1000, Math.floor(maxNodes)));
  const wantedRole = filterRole?.trim().toLowerCase() || null;
  const simplified: Array<{
    ref?: string;
    role?: string;
    name?: string;
    value?: string;
  }> = [];
  for (const raw of nodes) {
    if (!isRecord(raw)) continue;
    const node = raw as CdpAccessibilityNode;
    const role = propertyValue(node.role);
    const name = propertyValue(node.name);
    const value = propertyValue(node.value);
    const ignored = typeof node.ignored === 'boolean' ? node.ignored : undefined;
    if (ignored && !role && !name && !value) continue;
    // Filtered before the cap, never after. A large page has thousands of text
    // nodes ahead of its first button, so post-filtering would spend the whole
    // budget before reaching anything the caller asked for.
    if (wantedRole && (role ?? '').toLowerCase() !== wantedRole) continue;
    // `ref` is the DOM node behind the accessibility node — what click / type /
    // scroll resolve to a box. Container-only nodes have none.
    const ref = typeof node.backendDOMNodeId === 'number'
      ? String(node.backendDOMNodeId)
      : undefined;
    simplified.push({
      ...(ref ? { ref } : {}),
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(value ? { value } : {}),
    });
    if (simplified.length >= limit) break;
  }
  return simplified;
}

function propertyValue(property: unknown): string | undefined {
  if (!isRecord(property)) return undefined;
  const value = property.value;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}
