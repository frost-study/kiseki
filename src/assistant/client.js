/**
 * The page's side of the Claude bridge (tools/claude-bridge.mjs): plain fetch, no dependencies.
 *
 *   const bridge = createBridgeClient('/api/claude');
 *   await bridge.status()     // null when there is no bridge (a static host such as GitHub Pages)
 *   await bridge.chat({ conversation, text, context, backend, model, effort }, (event) => …)
 *
 * Events of a turn, in order: 'model', 'thinking', 'text_start', 'text' ({ text }), 'tool_start' ({ name }),
 * 'tool' ({ id, name, input }: run it and answer with toolResult), 'limits', 'notice', and last 'done' or 'error'.
 */

const HEADERS = { 'content-type': 'application/json', 'x-kiseki-bridge': '1' };

/** Split an event stream into its `data:` payloads (one JSON object each). */
export function sseParser(onEvent) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        onEvent(JSON.parse(data));
      } catch {
        /* a malformed event is skipped */
      }
    }
  };
}

export function createBridgeClient(base = '/api/claude') {
  const post = (path, body) => fetch(`${base}/${path}`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });

  return {
    async status() {
      try {
        const res = await fetch(`${base}/status`, { cache: 'no-store' });
        if (!res.ok || !String(res.headers.get('content-type')).includes('json')) return null;
        return await res.json();
      } catch {
        return null;
      }
    },

    /** Send one message and follow the turn until it ends. Resolves with the last event ('done' or 'error'). */
    async chat(request, onEvent) {
      const res = await post('chat', request).catch((e) => ({ ok: false, status: 0, error: e }));
      if (!res.ok) {
        let error = res.error?.message ?? `the bridge answered ${res.status}`;
        try {
          error = (await res.json()).error ?? error;
        } catch {
          /* keep the status text */
        }
        const event = { type: 'error', error };
        onEvent(event);
        return event;
      }
      let last = null;
      const feed = sseParser((event) => {
        if (event.type === 'done' || event.type === 'error') last = event;
        onEvent(event);
      });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          feed(value);
        }
      } catch (e) {
        if (!last) {
          last = { type: 'error', error: `the connection to the bridge was lost (${e.message})` };
          onEvent(last);
        }
      }
      if (!last) {
        last = { type: 'error', error: 'the turn ended without an answer' };
        onEvent(last);
      }
      return last;
    },

    toolResult: (conversation, id, result) => post('tool-result', { conversation, id, result }).catch(() => null),
    stop: (conversation) => post('stop', { conversation }).catch(() => null),
    reset: (conversation) => post('reset', { conversation }).catch(() => null),
  };
}
