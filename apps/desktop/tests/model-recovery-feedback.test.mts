import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelFallbackCard } from '../src/renderer/src/features/chat/components/message-bubble/model-fallback-card.tsx';
import { networkWaitingLabel, subscribeNetwork } from '../src/renderer/src/features/chat/hooks/use-network-online.ts';

test('network feedback is immediate for active turns and unsubscribes cleanly', () => {
 const target = new EventTarget(); let updates = 0;
 const unsubscribe = subscribeNetwork(() => updates++, target);
 target.dispatchEvent(new Event('offline'));
 assert.equal(updates, 1);
 assert.equal(networkWaitingLabel(false, true), 'Waiting for network…');
 assert.equal(networkWaitingLabel(true, true), undefined);
 assert.equal(networkWaitingLabel(false, false), undefined);
 target.dispatchEvent(new Event('online')); assert.equal(updates, 2);
 unsubscribe(); target.dispatchEvent(new Event('offline')); assert.equal(updates, 2);
});

test('switch card exposes a bounded timer without an interactive slider', () => {
 const html = renderToStaticMarkup(React.createElement(ModelFallbackCard, {message:'Switching to Work', seconds:3}));
 assert.match(html, /role="progressbar"/);
 assert.match(html, /aria-valuenow="2"/);
 assert.match(html, /Switching to Work/);
 assert.doesNotMatch(html, /type="range"/);
});
