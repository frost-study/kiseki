// Static dev server (no dependencies). Serves ES modules as they are, with caching disabled.
// It also hosts the Claude bridge under /api/claude/ (see tools/claude-bridge.mjs), so the demo page can take instructions
// for Claude; set KISEKI_CLAUDE=0 to serve files only.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeBridge } from './claude-bridge.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.env.PORT || process.argv[2] || 5177);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
};

const bridge = process.env.KISEKI_CLAUDE === '0' ? null : createClaudeBridge({ root, port });

const server = createServer(async (req, res) => {
  if (bridge && (await bridge.handle(req, res))) return;
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = normalize(join(root, path));
    if (!file.startsWith(root)) throw Object.assign(new Error('forbidden'), { code: 403 });
    // Local secrets (.env.local holds an API key) are never served.
    if (/(^|[\\/])\.env/.test(file.slice(root.length))) throw Object.assign(new Error('forbidden'), { code: 403 });
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': types[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
      // Let pages on other sites load embed.js (module loading requires CORS permission).
      'access-control-allow-origin': '*',
    });
    res.end(body);
  } catch (e) {
    res.writeHead(e.code === 403 ? 403 : 404, { 'content-type': 'text/plain' });
    res.end(e.code === 403 ? 'forbidden' : 'not found');
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Kiseki Chart → http://localhost:${port}${bridge ? '  (Claude bridge on)' : ''}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    bridge?.close();
    server.close();
    process.exit(0);
  });
}
