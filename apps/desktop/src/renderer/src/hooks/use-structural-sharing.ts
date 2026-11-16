import * as React from 'react';
import { replaceEqualDeep } from '@tanstack/react-query';

/**
 * `value`, sharing structure with what the last commit rendered: every part
 * deep-equal to before keeps its old identity, so memoized children fed from
 * those parts skip their render. For trees rebuilt from scratch on each
 * update, like a streamed message's timeline. Plain objects and arrays only;
 * anything else counts as changed when its identity does.
 */
function useStructuralSharing<T>(value: T): T {
  const committed = React.useRef(value);
  const shared = React.useMemo(() => replaceEqualDeep(committed.current, value), [value]);

  React.useLayoutEffect(() => {
    committed.current = shared;
  }, [shared]);

  return shared;
}

export { useStructuralSharing };
