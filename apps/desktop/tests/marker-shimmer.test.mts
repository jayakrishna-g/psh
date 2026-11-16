import assert from 'node:assert/strict';
import test from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { LlmRetryFailureNotice } from '../src/renderer/src/features/chat/components/chat-shell/llm-retry-failure-notice.tsx';
import { StreamingStatus } from '../src/renderer/src/features/chat/components/message-bubble/streaming-status.tsx';
import { Marker, MarkerContent, MarkerIcon } from '../src/renderer/src/ui/marker.tsx';

test('Marker exposes semantic slots and variants', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      Marker,
      { role: 'status', variant: 'separator' },
      React.createElement(MarkerIcon, null, '•'),
      React.createElement(MarkerContent, null, 'Conversation compacted'),
    ),
  );

  assert.match(html, /data-slot="marker"/);
  assert.match(html, /data-variant="separator"/);
  assert.match(html, /role="status"/);
  assert.match(html, /data-slot="marker-icon"/);
  assert.match(html, /data-slot="marker-content"/);
});

test('streaming status renders accumulated retry messages on separate lines', () => {
  const html = renderToStaticMarkup(
    React.createElement(StreamingStatus, {
      label: 'Retrying 1/4\nRetrying 2/4',
    }),
  );

  assert.match(html, /Retrying 1\/4<br\/>Retrying 2\/4/);
});

test('exhausted retry notice retains every attempt and offers retry', () => {
  const html = renderToStaticMarkup(
    React.createElement(LlmRetryFailureNotice, {
      status: {
        message: 'Unable to reach the model after 5 attempts.',
        messages: [
          'Retrying 1/4',
          'Retrying 2/4',
          'Retrying 3/4',
          'Retrying 4/4',
          'Unable to reach the model after 5 attempts.',
        ],
        exhausted: true,
        retryAttempt: 4,
        maxRetries: 4,
        waitSeconds: 0,
      },
      retryLabel: 'Retry',
      onRetry: () => {},
    }),
  );

  assert.match(
    html,
    /Retrying 1\/4[\s\S]*Retrying 2\/4[\s\S]*Retrying 3\/4[\s\S]*Retrying 4\/4[\s\S]*Unable to reach the model after 5 attempts\./,
  );
  assert.match(html, /<button[^>]*>[\s\S]*Retry[\s\S]*<\/button>/);
});
