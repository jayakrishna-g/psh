import { Kbd, KbdGroup } from '@/ui/kbd';
import {
  bindingKeys,
  formatBinding,
  useShortcuts,
  type ActionId,
  type KeyBinding,
} from '@/features/settings/lib/shortcuts-store';

/** A binding's keys, one keycap each, as this platform writes them. */
export function BindingKeys({
  binding,
  className,
  keyClassName,
}: {
  binding: KeyBinding;
  className?: string;
  keyClassName?: string;
}) {
  return (
    <KbdGroup className={className} aria-label={formatBinding(binding)}>
      {bindingKeys(binding).map((key, index) => (
        <Kbd key={`${index}:${key}`} className={keyClassName} aria-hidden>
          {key}
        </Kbd>
      ))}
    </KbdGroup>
  );
}

/** An action's current shortcut, following the user's own binding. */
export function ShortcutKeys({
  action,
  className,
  keyClassName,
}: {
  action: ActionId;
  className?: string;
  keyClassName?: string;
}) {
  const map = useShortcuts();
  return <BindingKeys binding={map[action]} className={className} keyClassName={keyClassName} />;
}
