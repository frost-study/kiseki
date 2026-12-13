// The local bridge between a Kiseki page and Claude, mounted by tools/serve.mjs under /api/claude/.
//
// Claude runs as Claude Code (`claude -p`), one process per conversation, with no built-in tools at all: its only tools are
// the chart's (src/assistant/schema.js), served to it by tools/kiseki-mcp.mjs. When Claude calls one, the MCP server asks
// this bridge, the bridge hands the call to the page over the open chat stream, the page runs it on the chart
// (src/assistant/actions.js) and posts the result back.
//
//   page ──POST /chat──▶ bridge ──stdin──▶ claude -p ──stdio──▶ kiseki-mcp.mjs ──POST /mcp/call──▶ bridge
//   page ◀──event stream (text, tool calls)── bridge                     (and back, with the page's result)
//
// Two ways to pay, chosen per conversation in the panel:
//   subscription  the Claude Code login on this machine (Pro / Max), billed against the plan's usage limits.
//                 ANTHROPIC_API_KEY is removed from the child's environment, so the plan is what pays.
//   api           pay as you go with an API key. Claude Code runs with --bare, which uses the key and never the login.
//                 Where the key comes from, first found wins (see apiCredential):
//                   1. KISEKI_API_KEY_COMMAND (environment or .env.local): a command that prints the key, such as
//                      `op read "op://Private/Anthropic/credential"` for 1Password. It becomes Claude Code's apiKeyHelper.
//                   2. the macOS Keychain item `kiseki-anthropic-api-key` (KISEKI_KEYCHAIN_SERVICE to rename), read by
//                      `security find-generic-password … -w`, also as the apiKeyHelper.
//                   3. ANTHROPIC_API_KEY in the environment, then in .env.local.
//                 With 1 and 2 the key never passes through this process: Claude Code runs the command itself.
//
// Only this machine can use it: the server listens on 127.0.0.1, requests must name localhost as their host, page requests
// carry a custom header (so other sites cannot send them without a CORS preflight, which is refused), and the MCP server
// proves itself with a token made at startup.
import { spawn, execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { MCP_SERVER, SYSTEM_PROMPT, toolName } from '../src/assistant/schema.js';

export const MODELS = [
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];
export const EFFORTS = ['low', 'medium', 'high'];
const DEFAULTS = { model: 'opus', effort: 'medium' };

const TOOL_TIMEOUT = 90_000;
const IDLE_TIMEOUT = 30 * 60_000;
const MAX_BODY = 4 << 20;

/** Lines of `KEY=value` (quotes optional, # comments), as in a .env file. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    out[m[1]] = value;
  }
  return out;
}

/** Split a byte stream into lines (Claude Code's stream-json is one JSON object per line). */
export function lineReader(onLine) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) onLine(line);
    }
  };
}

/** Where the `claude` executable is: KISEKI_CLAUDE_BIN, the PATH, or the usual install places (a dev server started from an app may have a short PATH). */
export function findClaude(env = process.env) {
  if (env.KISEKI_CLAUDE_BIN) return env.KISEKI_CLAUDE_BIN;
  const dirs = [...String(env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of dirs) {
    if (dir && existsSync(join(dir, 'claude'))) return join(dir, 'claude');
  }
  return null;
}

const run = (file, args, env, timeout = 15_000) =>
  new Promise((resolve) => {
    execFile(file, args, { env, timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout), stderr: String(stderr) }));
  });

/**
 * @param {object} options
 * @param {string} options.root     repository root (for .env.local and tools/kiseki-mcp.mjs)
 * @param {number} options.port     the port the server listens on (the MCP server calls back there)
 * @param {object} [options.env]    environment (process.env)
 */
export function createClaudeBridge({ root, port, env = process.env }) {
  const token = randomBytes(24).toString('hex');
  const mcpScript = join(root, 'tools', 'kiseki-mcp.mjs');
  const workDir = join(tmpdir(), 'kiseki-claude');
  mkdirSync(workDir, { recursive: true });

  /** @type {Map<string, Conversation>} */
  const conversations = new Map();
  let statusCache = null;

  /* ───────────── Credentials and status ───────────── */

  const envFile = () => {
    try {
      return parseEnvFile(readFileSync(join(root, '.env.local'), 'utf8'));
    } catch {
      return {};
    }
  };
  const keychainService = env.KISEKI_KEYCHAIN_SERVICE || 'kiseki-anthropic-api-key';
  const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

  /**
   * Where the API key comes from, without reading the key itself when a command or the Keychain holds it:
   * { source, helper } (a command Claude Code runs as its apiKeyHelper) or { source, key }, or null.
   * Read again for every status check and conversation, so a key added later is picked up without a restart.
   */
  async function apiCredential() {
    const file = envFile();
    const command = env.KISEKI_API_KEY_COMMAND || file.KISEKI_API_KEY_COMMAND;
    if (command) return { source: 'command', helper: command };
    if (process.platform === 'darwin') {
      // Without -w the item's attributes are printed, not the secret: enough to know it is there.
      const found = await run('/usr/bin/security', ['find-generic-password', '-s', keychainService], env, 5000);
      if (!found.error) return { source: 'keychain', helper: `/usr/bin/security find-generic-password -s ${shellQuote(keychainService)} -w` };
    }
    if (env.ANTHROPIC_API_KEY) return { source: 'env', key: env.ANTHROPIC_API_KEY };
    if (file.ANTHROPIC_API_KEY) return { source: '.env.local', key: file.ANTHROPIC_API_KEY };
    return null;
  }

  async function apiStatus() {
    const credential = await apiCredential();
    return credential
      ? { available: true, source: credential.source }
      : { available: false, reason: `store the key in the macOS Keychain as ${keychainService}, set KISEKI_API_KEY_COMMAND (1Password: op read …), or set ANTHROPIC_API_KEY` };
  }

  async function status() {
    if (statusCache && Date.now() - statusCache.at < 20_000) return { ...statusCache.value, api: await apiStatus() };
    const bin = findClaude(env);
    const cli = { installed: false };
    let subscription = { available: false, reason: 'Claude Code (the claude command) is not installed' };
    if (bin) {
      const version = await run(bin, ['--version'], env);
      if (!version.error) {
        cli.installed = true;
        cli.version = version.stdout.trim().split(/\s/)[0];
        const auth = await run(bin, ['auth', 'status', '--json'], childEnv('subscription'));
        try {
          const info = JSON.parse(auth.stdout);
          const viaPlan = info.loggedIn && info.authMethod === 'claude.ai';
          subscription = viaPlan
            ? { available: true, plan: info.subscriptionType ?? null }
            : { available: false, reason: info.loggedIn ? 'Claude Code is signed in with an API key, not a Claude plan' : 'Claude Code is not signed in: run `claude` and /login' };
        } catch {
          subscription = { available: false, reason: 'could not read `claude auth status`' };
        }
      }
    }
    const value = { cli, subscription, models: MODELS, efforts: EFFORTS, defaults: DEFAULTS };
    statusCache = { at: Date.now(), value };
    return { ...value, api: await apiStatus() };
  }

  /**
   * The child's environment: the plan's login for 'subscription' (no API key in sight), and for 'api' the key itself
   * only when it came from the environment or .env.local (a helper command is passed with --settings instead).
   */
  function childEnv(backend, conversation = null, credential = null) {
    const out = { ...env };
    delete out.ANTHROPIC_API_KEY;
    delete out.ANTHROPIC_AUTH_TOKEN;
    delete out.CLAUDECODE; // a dev server started from inside Claude Code must not look like a nested session
    if (backend === 'api' && credential?.key) out.ANTHROPIC_API_KEY = credential.key;
    if (conversation) {
      out.KISEKI_BRIDGE_URL = `http://127.0.0.1:${port}/api/claude/mcp/call`;
      out.KISEKI_TOKEN = token;
      out.KISEKI_CONVERSATION = conversation;
    }
    return out;
  }

  /* ───────────── Conversations (one Claude Code process each) ───────────── */

  class Conversation {
    constructor(id, { backend, model, effort, credential = null }) {
      this.id = id;
      this.backend = backend;
      this.credential = credential;
      this.model = model;
      this.effort = effort;
      this.stream = null; // the page's open event stream during a turn
      this.busy = false;
      this.pending = new Map(); // tool call id → { resolve, timer }
      this.lastUsed = Date.now();
      this.stderr = '';
      this.costUsd = 0;
      this.turnTools = 0;
      this.proc = this.#spawn();
    }

    #spawn() {
      const mcpConfig = {
        mcpServers: {
          [MCP_SERVER]: { type: 'stdio', command: process.execPath, args: [mcpScript], env: { KISEKI_BRIDGE_URL: `http://127.0.0.1:${port}/api/claude/mcp/call`, KISEKI_TOKEN: token, KISEKI_CONVERSATION: this.id } },
        },
      };
      const args = [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--model', this.model,
        '--effort', this.effort,
        '--system-prompt', SYSTEM_PROMPT,
        '--tools', '',
        '--mcp-config', JSON.stringify(mcpConfig),
        '--strict-mcp-config',
        '--allowedTools', `mcp__${MCP_SERVER}`,
        '--permission-mode', 'dontAsk',
        '--permission-prompts', 'none',
        '--setting-sources', '',
        '--no-session-persistence',
      ];
      // This process shows up beside the person's other Claude Code sessions on the machine; it turns away their
      // messages, so only the chart page ever speaks in this conversation.
      const settings = { crossSessionInbound: 'refuse' };
      if (this.backend === 'api') {
        args.unshift('--bare');
        if (this.credential?.helper) settings.apiKeyHelper = this.credential.helper;
      }
      args.push('--settings', JSON.stringify(settings));
      const proc = spawn(findClaude(env) ?? 'claude', args, { cwd: workDir, env: childEnv(this.backend, this.id, this.credential), stdio: ['pipe', 'pipe', 'pipe'] });
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', lineReader((line) => this.#onLine(line)));
      proc.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk).slice(-4000);
      });
      proc.on('error', (e) => this.#died(`could not start Claude Code: ${e.message}`));
      proc.on('exit', (code, signal) => this.#died(this.closing ? null : `Claude Code stopped (${signal ?? `exit ${code}`})${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`));
      proc.stdin.on('error', () => {});
      return proc;
    }

    send(event) {
      if (!this.stream || this.stream.writableEnded) return;
      this.stream.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    #onLine(line) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      switch (msg.type) {
        case 'system':
          if (msg.subtype === 'init') {
            const server = msg.mcp_servers?.find((s) => s.name === MCP_SERVER);
            if (server && server.status !== 'connected') this.send({ type: 'notice', text: `chart tools: ${server.status}` });
            this.send({ type: 'model', model: msg.model });
          }
          break;
        case 'stream_event': {
          const e = msg.event;
          if (msg.parent_tool_use_id) break;
          if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') this.send({ type: 'text', text: e.delta.text });
          else if (e?.type === 'content_block_start' && e.content_block?.type === 'tool_use') this.send({ type: 'tool_start', name: toolName(e.content_block.name) });
          else if (e?.type === 'content_block_start' && e.content_block?.type === 'text') this.send({ type: 'text_start' });
          else if (e?.type === 'content_block_start' && e.content_block?.type === 'thinking') this.send({ type: 'thinking' });
          break;
        }
        case 'rate_limit_event': {
          const windows = msg.rate_limit_info?.unifiedWindows;
          if (windows) this.send({ type: 'limits', windows: Object.fromEntries(Object.entries(windows).map(([k, w]) => [k, { utilization: w.utilization, resetsAt: w.resetsAt }])) });
          break;
        }
        case 'result':
          this.costUsd += msg.total_cost_usd ?? 0;
          this.#endTurn({
            type: 'done',
            ok: !msg.is_error && msg.subtype === 'success' && !this.interrupting,
            // A turn the person stopped ends as an error result with internal details: report it as stopped, nothing more.
            ...(this.interrupting ? { stopped: true } : {}),
            stopReason: msg.stop_reason ?? null,
            error: msg.is_error && !this.interrupting ? (Array.isArray(msg.errors) ? msg.errors.join('; ') : msg.result) || msg.subtype : null,
            usage: msg.usage ? { input: (msg.usage.input_tokens ?? 0) + (msg.usage.cache_read_input_tokens ?? 0) + (msg.usage.cache_creation_input_tokens ?? 0), output: msg.usage.output_tokens ?? 0 } : null,
            costUsd: msg.total_cost_usd ?? null,
            totalCostUsd: this.costUsd,
            durationMs: msg.duration_ms ?? null,
          });
          break;
        default:
      }
    }

    #endTurn(event) {
      this.send(event);
      this.stream?.end();
      this.stream = null;
      this.busy = false;
      this.lastUsed = Date.now();
      for (const [id, call] of this.pending) {
        clearTimeout(call.timer);
        call.resolve({ content: [{ type: 'text', text: 'the turn ended before the page answered' }], isError: true });
        this.pending.delete(id);
      }
    }

    #died(reason) {
      if (this.dead) return;
      this.dead = true;
      this.#forget();
      if (this.busy) this.#endTurn({ type: 'error', error: reason ?? 'stopped' });
    }

    /** One message from the person, with the chart state the page attached. */
    ask(text, context, stream) {
      this.busy = true;
      this.interrupting = false;
      this.stream = stream;
      this.lastUsed = Date.now();
      this.turnTools = 0;
      const body = context ? `<chart_state>\n${JSON.stringify(context)}\n</chart_state>\n\n${text}` : text;
      this.proc.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: body }] } })}\n`);
    }

    /** Claude Code asked for a tool (through the MCP server): hand it to the page and wait for its answer. */
    callTool(name, input) {
      if (!this.stream) return Promise.resolve({ content: [{ type: 'text', text: 'the chart page is not connected' }], isError: true });
      const id = randomUUID();
      this.turnTools++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve({ content: [{ type: 'text', text: 'the chart page did not answer in time' }], isError: true });
        }, TOOL_TIMEOUT);
        this.pending.set(id, { resolve, timer });
        this.send({ type: 'tool', id, name, input });
      });
    }

    toolResult(id, result) {
      const call = this.pending.get(id);
      if (!call) return false;
      clearTimeout(call.timer);
      this.pending.delete(id);
      call.resolve(normalizeResult(result));
      return true;
    }

    /** Stop the current turn. Claude Code takes an interrupt on stdin; if it does not end the turn soon, the process goes. */
    interrupt() {
      if (!this.busy) return;
      this.interrupting = true;
      for (const [id, call] of this.pending) {
        clearTimeout(call.timer);
        call.resolve({ content: [{ type: 'text', text: 'stopped by the person' }], isError: true });
        this.pending.delete(id);
      }
      this.proc.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })}\n`);
      const proc = this.proc;
      setTimeout(() => {
        if (this.busy && this.proc === proc) {
          this.#endTurn({ type: 'done', ok: false, stopped: true });
          this.close();
        }
      }, 4000);
    }

    /** Leave the list, unless a newer process already holds the id (a restart with another model). */
    #forget() {
      if (conversations.get(this.id) === this) conversations.delete(this.id);
    }

    close() {
      this.closing = true;
      this.#forget();
      try {
        this.proc.stdin.end();
        this.proc.kill();
      } catch {
        /* already gone */
      }
    }
  }

  const idleTimer = setInterval(() => {
    for (const c of conversations.values()) if (!c.busy && Date.now() - c.lastUsed > IDLE_TIMEOUT) c.close();
  }, 60_000);
  idleTimer.unref?.();

  /* ───────────── HTTP ───────────── */

  const hostOk = (req) => {
    const host = String(req.headers.host ?? '');
    return host === `localhost:${port}` || host === `127.0.0.1:${port}` || host === `[::1]:${port}`;
  };
  const originOk = (req) => {
    const origin = req.headers.origin;
    return !origin || origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}` || origin === `http://[::1]:${port}`;
  };

  function reply(res, code, body) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw Object.assign(new Error('request too large'), { code: 413 });
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('not JSON'), { code: 400 });
    }
  }

  /** Handle /api/claude/*; returns false for any other path (the static server takes those). */
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/claude/')) return false;
    const route = url.pathname.slice('/api/claude/'.length);
    try {
      if (!hostOk(req) || !originOk(req)) return reply(res, 403, { error: 'only pages on this machine can use the bridge' }), true;

      // From the MCP server (a child of a Claude Code process), proven by the startup token.
      if (route === 'mcp/call' && req.method === 'POST') {
        if (req.headers['x-kiseki-token'] !== token) return reply(res, 403, { error: 'bad token' }), true;
        const { conversation, name, input } = await readJson(req);
        const c = conversations.get(conversation);
        const result = c ? await c.callTool(name, input ?? {}) : { content: [{ type: 'text', text: 'that conversation has ended' }], isError: true };
        return reply(res, 200, result), true;
      }

      if (req.method === 'GET' && route === 'status') return reply(res, 200, await status()), true;

      // Everything else comes from the page, with the custom header that a cross-site request cannot send unasked.
      if (req.method !== 'POST' || req.headers['x-kiseki-bridge'] !== '1') return reply(res, req.method === 'OPTIONS' ? 403 : 405, { error: 'not allowed' }), true;
      const body = await readJson(req);

      if (route === 'chat') {
        const { conversation: id, text, context } = body;
        if (typeof id !== 'string' || !/^[\w-]{8,64}$/.test(id) || typeof text !== 'string' || !text.trim()) return reply(res, 400, { error: 'conversation and text are required' }), true;
        const backend = body.backend === 'api' ? 'api' : 'subscription';
        const model = MODELS.some((m) => m.id === body.model) ? body.model : DEFAULTS.model;
        const effort = EFFORTS.includes(body.effort) ? body.effort : DEFAULTS.effort;
        const st = await status();
        if (!st.cli.installed) return reply(res, 503, { error: 'Claude Code (the claude command) is not installed on this machine' }), true;
        if (!st[backend].available) return reply(res, 503, { error: st[backend].reason }), true;
        let c = conversations.get(id);
        if (c && (c.backend !== backend || c.model !== model || c.effort !== effort)) {
          c.close();
          c = null;
        }
        if (c?.busy) return reply(res, 409, { error: 'Claude is still answering the previous message' }), true;
        if (!c) {
          const credential = backend === 'api' ? await apiCredential() : null;
          c = new Conversation(id, { backend, model, effort, credential });
          conversations.set(id, c);
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(': open\n\n');
        const conv = c;
        res.on('close', () => {
          // The page went away mid-turn (reload, closed tab): stop the turn rather than run tools on nothing.
          if (conv.stream === res && conv.busy) conv.interrupt();
        });
        conv.ask(text, context, res);
        return true;
      }

      if (route === 'tool-result') {
        const c = conversations.get(body.conversation);
        const ok = !!c && c.toolResult(body.id, body.result);
        return reply(res, ok ? 200 : 404, { ok }), true;
      }
      if (route === 'stop') {
        conversations.get(body.conversation)?.interrupt();
        return reply(res, 200, { ok: true }), true;
      }
      if (route === 'reset') {
        conversations.get(body.conversation)?.close();
        return reply(res, 200, { ok: true }), true;
      }
      return reply(res, 404, { error: 'no such route' }), true;
    } catch (e) {
      if (!res.headersSent) reply(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
      return true;
    }
  }

  function close() {
    clearInterval(idleTimer);
    for (const c of [...conversations.values()]) c.close();
  }

  return { handle, close, status, conversations, token };
}

/** A tool result from the page, made safe to hand to Claude (MCP content: text and PNG/JPEG/WebP/GIF images only). */
export function normalizeResult(result) {
  const content = [];
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text.slice(0, 200_000) });
    else if (block?.type === 'image' && typeof block.data === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(block.mimeType)) content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
  }
  if (!content.length) content.push({ type: 'text', text: result?.isError ? 'failed' : 'done' });
  return { content, ...(result?.isError ? { isError: true } : {}) };
}
