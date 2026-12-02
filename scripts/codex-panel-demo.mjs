import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const assets = new URL('../chrome-extension/public/codex-panel/', import.meta.url);
const files = new Map([
  ['/codex/', ['index.html', 'text/html']],
  ['/codex/live.js', ['live.js', 'text/javascript']],
  ['/codex/live.css', ['live.css', 'text/css']],
]);

// Fixed, fictional events make the same thread switch reproducible on every run.
const start = Date.UTC(2025, 0, 1, 4, 20) / 1000;
const row = (id, seconds, kind, text, detail) => ({
  id, kind, text, detail, at: start + seconds, status: 'completed',
});
const job = {
  job_id: 'docs-example',
  root_thread_id: 'main',
  task: '请检查示例项目的文档链接，并汇总结果。',
  status: 'completed',
  started_at: start,
  finished_at: start + 18,
  threads: [
    {
      thread_id: 'main',
      timeline: [
        row('intro', 0, 'commentary', '我会先列出文档，再让子代理核对链接目标。'),
        row('scan', 2, 'command', '列出项目里的文档', 'git ls-files "*.md"'),
        row('delegate', 5, 'collab', '已将 README 的链接交给「链接检查」子代理。'),
        row('answer', 18, 'final', '检查完成。README 里的 **3 个链接**都有对应文件。'),
      ],
    },
    {
      thread_id: 'links',
      parent_id: 'main',
      label: '链接检查',
      task: '核对 README 的相对链接目标。',
      status: 'completed',
      started_at: start + 5,
      finished_at: start + 16,
      timeline: [
        row('read', 7, 'commentary', 'README 里有三个相对链接，我正在逐个核对目标。'),
        row('report', 16, 'final', '三个文件均存在，结果已交回主线程。'),
      ],
    },
  ],
};

export function createDemoServer() {
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, type, body) => {
      response.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` });
      response.end(body);
    };
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) {
      return send(403, 'text/plain', 'Unexpected Host');
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return send(405, 'application/json', JSON.stringify({ error: 'Read-only example' }));
    }
    const path = request.url.split('?')[0];
    if (path === '/codex/jobs') return send(200, 'application/json', JSON.stringify({ jobs: [job] }));
    if (path === '/codex/models') return send(200, 'application/json', JSON.stringify({ models: [] }));
    const file = files.get(path);
    if (!file) return send(404, 'text/plain', 'Not found');
    try {
      return send(200, file[1], await readFile(new URL(file[0], assets)));
    } catch {
      return send(500, 'text/plain', 'Panel asset unavailable');
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createDemoServer();
  server.listen(0, '127.0.0.1', () => {
    console.log(`Open http://127.0.0.1:${server.address().port}/codex/ for the read-only example. Press Ctrl+C to stop.`);
  });
}
