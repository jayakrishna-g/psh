/**
 * InstructionsField — the scheduled-task prompt box, with a `/` skill picker.
 *
 * Skills already work in a scheduled run: the scheduler drains
 * `SessionManager.run_prompt`, the same entry point chat uses, so the agent it
 * builds carries the workspace's `SkillsToolset` either way. A skill is a tool
 * the model may call, never prompt syntax the runtime expands — which is why
 * the instructions are stored and replayed verbatim.
 *
 * What was missing was discovery: this is a plain form field, so unlike the
 * composer there was no way to see which skills a workspace has or to get the
 * name right. The picker only inserts literal `/name` text; nothing here
 * changes how the prompt is executed.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
// Aliased: React's KeyboardEvent would otherwise shadow the DOM one that the
// window-level Escape listener below is typed against.
import type {
  KeyboardEvent as ReactKeyboardEvent,
  ChangeEvent,
  SyntheticEvent,
} from 'react';
import type { SkillInfo } from 'cairnly-runtime-bindings/types';
import { useInstalledSkills } from '@/features/chat/hooks/use-installed-skills';
import { Textarea } from '@/ui/textarea';
import { cn } from '@/lib/utils';
import { activeSkillQuery, filterSkills } from '../lib/skill-token';

interface InstructionsFieldProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  runtimeUrl: string;
  /** Skills are per-workspace; empty falls back to the global set. */
  workspaceId: string;
  placeholder?: string;
  required?: boolean;
  className?: string;
}

export function InstructionsField({
  id,
  value,
  onChange,
  runtimeUrl,
  workspaceId,
  placeholder,
  required,
  className,
}: InstructionsFieldProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);

  const skillsQuery = useInstalledSkills(runtimeUrl, workspaceId || null);
  const skills = useMemo(() => skillsQuery.data ?? [], [skillsQuery.data]);

  const token = dismissed ? null : activeSkillQuery(value, caret);
  const matches = useMemo(
    () => (token ? filterSkills(skills, token.query) : []),
    [skills, token],
  );

  const open = Boolean(token) && matches.length > 0;

  const sync = (e: SyntheticEvent<HTMLTextAreaElement>) => {
    setCaret(e.currentTarget.selectionStart ?? 0);
    setHighlight(0);
  };

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setDismissed(false);
    setHighlight(0);
    setCaret(e.target.selectionStart ?? 0);
    onChange(e.target.value);
  };

  const insert = (skill: SkillInfo) => {
    const at = activeSkillQuery(value, caret);
    if (!at) return;
    const next = `${value.slice(0, at.start)}/${skill.name} ${value.slice(caret)}`;
    const pos = at.start + skill.name.length + 2;
    onChange(next);
    setDismissed(true);
    // The value lands through the parent, so wait for the commit before
    // putting the caret back where the author was typing.
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
      setCaret(pos);
    });
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!open) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => (h + 1) % matches.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => (h - 1 + matches.length) % matches.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      insert(matches[Math.min(highlight, matches.length - 1)]!);
    }
    // Escape is handled in a capture-phase listener below, not here.
  };

  // Radix's Dialog closes on Escape from a `document` listener registered with
  // capture, and it mounts before this menu opens -- so in that phase, on that
  // node, it always runs first and the dialog closes with the draft unsaved.
  // A React handler cannot outrun it either. `window` sits above `document` in
  // the capture path, so a listener here is genuinely first: the menu takes the
  // first Escape, and a second one still closes the dialog as people expect.
  useEffect(() => {
    if (!open) return;
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setDismissed(true);
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    return () => window.removeEventListener('keydown', onKeyDownCapture, true);
  }, [open]);

  return (
    <div className="relative">
      <Textarea
        id={id}
        ref={ref}
        value={value}
        onChange={handleChange}
        onSelect={sync}
        onClick={sync}
        onKeyUp={sync}
        onKeyDown={handleKeyDown}
        onBlur={() => setDismissed(true)}
        placeholder={placeholder}
        className={className}
        required={required}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? `${id}-skills` : undefined}
        aria-autocomplete="list"
      />
      {open ? (
        <ul
          id={`${id}-skills`}
          role="listbox"
          className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md"
        >
          {matches.map((skill, i) => (
            <li key={skill.name}>
              <button
                type="button"
                role="option"
                aria-selected={i === highlight}
                // Keep focus in the textarea so the caret stays valid.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => insert(skill)}
                className={cn(
                  'flex w-full flex-col items-start gap-0.5 rounded-sm px-2 py-1.5 text-left',
                  i === highlight ? 'bg-accent text-accent-foreground' : 'text-foreground',
                )}
              >
                <span className="text-sm font-medium">/{skill.name}</span>
                {skill.description ? (
                  <span className="line-clamp-2 text-xs text-muted-foreground">
                    {skill.description}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {skills.length > 0 ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          Type <span className="font-medium text-foreground">/</span> to use a skill.
        </p>
      ) : null}
    </div>
  );
}
