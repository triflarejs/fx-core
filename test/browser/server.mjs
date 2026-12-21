/** Static file server for the browser harness. */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.yml': 'text/yaml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

/**
 * Serve `root` on `127.0.0.1` with a random port.
 * `mounts` maps a URL prefix (ending in `/`) to a directory outside `root`.
 */
export async function startServer(root, mounts = {}) {
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      const mount = Object.entries(mounts).find(([prefix]) => pathname.startsWith(prefix));
      const relative = pathname.replace(/^\/+/, '');
      const file = mount ? path.join(mount[1], pathname.slice(mount[0].length)) : path.resolve(root, relative);
      const base = mount ? path.resolve(mount[1]) : root;
      if (file !== base && !file.startsWith(`${base}${path.sep}`)) {
        response.writeHead(403).end('forbidden');
        return;
      }
      const data = await readFile(file);
      response.writeHead(200, {
        'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        // SharedArrayBuffer prompt bridge needs a cross-origin isolated page.
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
        'cross-origin-resource-policy': 'same-origin',
      });
      response.end(data);
    } catch (error) {
      response.writeHead(error?.code === 'ENOENT' ? 404 : 500).end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
