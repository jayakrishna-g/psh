// Independent interoperability peer using the official TypeScript ACP SDK.
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const { agent, methods, ndJsonStream } = await import(pathToFileURL(process.argv[2]).href);
const app = agent({ name: 'typescript-test-agent' });
app.onRequest(methods.agent.initialize, () => ({
  protocolVersion: 1,
  agentCapabilities: { loadSession: false },
  agentInfo: { name: 'typescript-test-agent', version: '1.0' },
}));
app.onRequest(methods.agent.session.new, () => ({ sessionId: randomUUID() }));
app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
  const sessionId = params.sessionId;
  await client.notify(methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'tool_call', toolCallId: 'ts-tool', title: 'Independent tool',
      kind: 'execute', status: 'pending', rawInput: { command: 'echo example' },
    },
  });
  const response = await client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId: 'ts-tool', title: 'Independent tool', kind: 'execute' },
    options: [
      { optionId: 'ts-allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'ts-deny', name: 'Deny once', kind: 'reject_once' },
    ],
  });
  const choice = response.outcome.outcome === 'selected' ? response.outcome.optionId : null;
  await client.notify(methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'ts-tool',
      status: choice === 'ts-allow' ? 'completed' : 'failed',
      rawOutput: { choice },
    },
  });
  const text = params.prompt.filter((part) => part.type === 'text').map((part) => part.text).join('');
  await client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `TS: ${text}` } },
  });
  return { stopReason: 'end_turn' };
});
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
