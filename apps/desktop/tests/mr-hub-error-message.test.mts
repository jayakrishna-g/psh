import assert from 'node:assert/strict';
import test from 'node:test';

import { errorMessageFrom } from '../src/renderer/src/features/mr-hub/api.ts';

// The reported bug: the Connect GitLab card showed a bare "Unauthorized" under
// the token field, so users concluded GitLab had rejected the PAT they had just
// pasted. The runtime had said exactly what was wrong and had never contacted
// GitLab at all.
test('the runtime auth refusal reaches the user instead of the HTTP reason phrase', () => {
  // local_runtime/deps.py: HTTPException(401, detail={code, message, request_id})
  const body = {
    detail: {
      code: 'runtime_transport_unauthorized',
      message: 'Missing or invalid bearer token',
      request_id: 'f528abe47fec4826',
    },
  };
  assert.equal(errorMessageFrom(body, 'Unauthorized'), 'Missing or invalid bearer token');
});

test("the stack's own ErrorEnvelope is understood, nested and flattened", () => {
  assert.equal(
    errorMessageFrom({ error: { code: 'unauthorized', message: 'Sign in to use MR Hub.' } }, 'Unauthorized'),
    'Sign in to use MR Hub.',
  );
  // The flattened spelling the runtime actually puts on the wire.
  assert.equal(
    errorMessageFrom({ code: 'unauthorized', message: 'Missing or invalid bearer token' }, 'Unauthorized'),
    'Missing or invalid bearer token',
  );
});

test('the shapes that already worked keep working', () => {
  assert.equal(errorMessageFrom({ detail: 'GitLab token not connected' }, 'x'), 'GitLab token not connected');
  assert.equal(
    errorMessageFrom({ detail: [{ msg: 'field required' }, { msg: 'not a string' }] }, 'x'),
    'field required; not a string',
  );
});

test('a genuine GitLab rejection is still reported as itself', () => {
  // This is what the card should say when the PAT really is bad -- it must stay
  // distinguishable from the runtime refusing the request.
  assert.equal(
    errorMessageFrom({ detail: 'Invalid GitLab token: HTTP 401.' }, 'Unauthorized'),
    'Invalid GitLab token: HTTP 401.',
  );
});

test('an unusable body falls back without throwing', () => {
  for (const body of [null, undefined, 'plain text', 42, [], {}, { detail: {} }, { detail: [] }]) {
    assert.equal(errorMessageFrom(body, 'Unauthorized'), 'Unauthorized');
  }
});
