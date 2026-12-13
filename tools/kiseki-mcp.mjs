// The chart's tools as an MCP server (stdio), for Claude Code. Started by tools/claude-bridge.mjs for each conversation;
// not meant to be run by hand.
//
// It lists the tools of src/assistant/schema.js and forwards every call to the bridge, which has the page run it on the
// chart the person is looking at. Environment: KISEKI_BRIDGE_URL, KISEKI_TOKEN, KISEKI_CONVERSATION.
import { createInterface } from 'node:readline';
import { TOOLS } from '../src/assistant/schema.js';

const { KISEKI_BRIDGE_URL: bridge, KISEKI_TOKEN: token, KISEKI_CONVERSATION: conversation } = process.env;
const PROTOCOL = '2025-06-18';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const answer = (id, result) => send({ jsonrpc: '2.0', id, result });
const error = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

const toolList = () =>
  TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema,
    annotations: { readOnlyHint: !!tool.readOnly, destructiveHint: false, openWorldHint: false },
  }));

async function call(name, input) {
  if (!TOOLS.some((tool) => tool.name === name)) return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
  try {
    const res = await fetch(bridge, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kiseki-token': token },
      body: JSON.stringify({ conversation, name, input }),
    });
    if (!res.ok) return { content: [{ type: 'text', text: `the bridge answered ${res.status}` }], isError: true };
    return await res.json();
  } catch (e) {
    return { content: [{ type: 'text', text: `could not reach the chart: ${e.message}` }], isError: true };
  }
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return error(null, -32700, 'parse error');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifications (initialized, cancelled) need no answer
  switch (method) {
    case 'initialize':
      return answer(id, {
        protocolVersion: params?.protocolVersion ?? PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'kiseki', title: 'Kiseki chart', version: '0.1.0' },
        instructions: 'Tools that read and change the Kiseki chart the person has open.',
      });
    case 'ping':
      return answer(id, {});
    case 'tools/list':
      return answer(id, { tools: toolList() });
    case 'tools/call':
      return answer(id, await call(params?.name, params?.arguments ?? {}));
    default:
      return error(id, -32601, `method not found: ${method}`);
  }
});
