import { memo, useMemo } from 'react';
import { ansiSpans } from '../lib/ansi-style';

/** Command output with its ANSI colours from the app's theme, light or dark. */
export const ThemedAnsi = memo(function ThemedAnsi({ text, className }: { text: string; className?: string }) {
  const spans = useMemo(() => ansiSpans(text), [text]);
  return (
    <code className={className}>
      {spans.map((span, index) => <span key={index} style={span.style}>{span.content}</span>)}
    </code>
  );
});
