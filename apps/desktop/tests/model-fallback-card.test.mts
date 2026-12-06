import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelFallbackCard } from '../src/renderer/src/features/chat/components/message-bubble/model-fallback-card.tsx';

test('fallback card announces the model switch and runtime countdown', () => {
  const message = 'Switching to cairnly-work as cairnly-coding is not reachable';
  const html = renderToStaticMarkup(React.createElement(ModelFallbackCard, { message, seconds: 3 }));
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.ok(html.includes(message));
  assert.match(html, />3s<\/span>/);
});


test('fallback card Stop button invokes the chat cancellation callback', () => {
  let stopped = 0;
  const element = ModelFallbackCard({ message: 'Switching to Work', seconds: 3, onStop: () => stopped++ });
  function buttons(node: any): any[] {
    if (!node || typeof node !== 'object') return [];
    // The Stop button sits in the banner's actions, beside its message.
    const children = [node.props?.children, node.props?.actions, node.props?.footer].flatMap((slot) => React.Children.toArray(slot));
    return [...(node.type === 'button' ? [node] : []), ...children.flatMap(buttons)];
  }
  const stop = buttons(element).find(button => button.props.children === 'Stop');
  assert.ok(stop, 'switch card must expose a Stop button');
  assert.equal(stop.props.autoFocus, true, 'Stop receives focus when the card mounts');
  stop.props.onClick();
  assert.equal(stopped, 1);
});
