// REST API：图库以「文件系统」方式暴露，**文件名就是路径**。
//
// 约定：
// - /api/diagrams/{name}：name 是文件名（URL 编码）；重名 409、不存在 404、非法名 400
// - /api/render：{source | name, format: 'svg'|'png', 渲染选项} → svg 文本或 png base64
// - 渲染选项沿用「跟随源码」语义：请求里没给的字段不传给引擎（AGENTS.md 坑 2）
// - 编译失败返回 422 + 结构化 errors

import Fastify, { type FastifyInstance } from 'fastify';
import { DiagramStore, normalizeName } from './db.js';
import { D2Engine, D2Error, pickCompileOptions } from './d2-engine.js';
import { parseD2Errors } from './errors.js';
import { svgToPng } from './raster.js';
import { DIST, META } from './generated/embedded.js';

export interface AppOptions {
  store: DiagramStore;
  engine: D2Engine;
  version: string;
}

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

function mimeOf(path: string): string {
  const ext = path.split('.').pop() ?? '';
  return MIME[ext] ?? 'application/octet-stream';
}

function b64ToBuffer(b64: string): Buffer {
  return Buffer.from(b64, 'base64');
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { store, engine, version } = opts;
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });

  // 兼容「空 body + Content-Type: application/json」的请求（DELETE 常见）：
  // Fastify 默认会 400（FST_ERR_CTP_EMPTY_JSON_BODY），这里让空 body 解析成 {}
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body && (body as string).trim() ? JSON.parse(body as string) : {});
    } catch (err) {
      (done as any)(err);
    }
  });

  // ── 跨域 + 预检 ───────────────────────────────────────────
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return payload;
  });
  app.options('/*', async (_req, reply) => reply.status(204).send());

  // ── 健康检查 ─────────────────────────────────────────────
  app.get('/api/health', async () => ({
    ok: true,
    app: 'd2studio',
    version,
    engine: { d2: META.d2Version },
    uptime: Math.round(process.uptime()),
  }));

  // ── 文件 CRUD（名字 = 路径） ──────────────────────────────
  app.get('/api/diagrams', async (req) => {
    const query = (req.query ?? {}) as Record<string, string>;
    const diagrams = store.list({
      q: query.q || undefined,
      tag: query.tag || undefined,
      includeSource: query.include === 'source',
    });
    return { diagrams };
  });

  app.post('/api/diagrams/:name', async (req, reply) => {
    const name = normalizeName((req.params as any).name);
    if (!name) return reply.status(400).send({ error: '文件名非法：不能为空、不能含 / 或 \\、不能是 . 或 ..' });
    const body = (req.body ?? {}) as Record<string, any>;
    if (typeof body.source === 'string' && body.source.length > 1_000_000) {
      return reply.status(413).send({ error: 'source 太大（上限 1MB）' });
    }
    const diagram = store.create(name, {
      description: typeof body.description === 'string' ? body.description : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      theme: typeof body.theme === 'string' ? body.theme : undefined,
    });
    if (!diagram) return reply.status(409).send({ error: `已存在同名文件「${name}」` });
    return reply.status(201).send({ diagram });
  });

  app.get('/api/diagrams/:name', async (req, reply) => {
    const name = normalizeName((req.params as any).name);
    if (!name) return reply.status(400).send({ error: '文件名非法' });
    const diagram = store.get(name);
    if (!diagram) return reply.status(404).send({ error: `文件「${name}」不存在` });
    return { diagram };
  });

  app.put('/api/diagrams/:name', async (req, reply) => {
    const name = normalizeName((req.params as any).name);
    if (!name) return reply.status(400).send({ error: '文件名非法' });
    const body = (req.body ?? {}) as Record<string, any>;
    const patch: Record<string, unknown> = {};
    if (typeof body.name === 'string') patch.name = body.name; // 改名
    if (typeof body.description === 'string') patch.description = body.description;
    if (Array.isArray(body.tags)) patch.tags = body.tags.map(String);
    if (typeof body.source === 'string') patch.source = body.source;
    if (typeof body.theme === 'string' || body.theme === null) patch.theme = body.theme;
    const diagram = store.update(name, patch as any);
    if (!diagram) {
      const target = typeof body.name === 'string' ? normalizeName(body.name) : null;
      if (target && target !== name && store.exists(target)) {
        return reply.status(409).send({ error: `已存在同名文件「${target}」` });
      }
      return reply.status(404).send({ error: `文件「${name}」不存在` });
    }
    return { diagram };
  });

  app.delete('/api/diagrams/:name', async (req, reply) => {
    const name = normalizeName((req.params as any).name);
    if (!name) return reply.status(400).send({ error: '文件名非法' });
    const ok = store.delete(name);
    if (!ok) return reply.status(404).send({ error: `文件「${name}」不存在` });
    return reply.status(204).send();
  });

  // ── 渲染（给 AI / 脚本用：写码 → 出图） ──────────────────
  app.post('/api/render', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, any>;
    let source: string | null = null;
    if (typeof body.name === 'string') {
      const n = normalizeName(body.name);
      const diagram = n ? store.get(n) : null;
      if (!diagram) return reply.status(404).send({ error: `文件「${n ?? body.name}」不存在` });
      source = diagram.source;
    } else if (typeof body.source === 'string' && body.source.trim()) {
      source = body.source;
    }
    if (source === null) {
      return reply.status(400).send({ error: '需要提供 source（D2 源码）或 name（图库里的文件名）' });
    }
    const format = body.format === 'png' ? 'png' : 'svg';
    const options = pickCompileOptions(body);
    try {
      const started = performance.now();
      const result = await engine.compileRender(source, options);
      const durationMs = Math.round(performance.now() - started);
      if (format === 'png') {
        const scale = options.scale ?? 1;
        const png = await svgToPng(result.svg, { scale });
        return {
          ok: true,
          format: 'png',
          pngBase64: png.toString('base64'),
          bytes: png.length,
          durationMs,
        };
      }
      return {
        ok: true,
        format: 'svg',
        svg: result.svg,
        renderOptions: result.renderOptions,
        durationMs,
        bytes: Buffer.byteLength(result.svg, 'utf8'),
      };
    } catch (err) {
      if (err instanceof D2Error) {
        return reply.status(422).send({ ok: false, errors: parseD2Errors(err.message) });
      }
      throw err;
    }
  });

  // ── 导出（给人和 AI 直接看的 URL） ───────────────────────
  app.get('/api/diagrams/:name/export.svg', async (req, reply) => exportImage(req, reply, 'svg'));
  app.get('/api/diagrams/:name/export.png', async (req, reply) => exportImage(req, reply, 'png'));

  async function exportImage(req: any, reply: any, format: 'svg' | 'png') {
    const name = normalizeName((req.params as any).name);
    if (!name) return reply.status(400).send({ error: '文件名非法' });
    const diagram = store.get(name);
    if (!diagram) return reply.status(404).send({ error: `文件「${name}」不存在` });
    const options = pickCompileOptions((req.query ?? {}) as Record<string, unknown>);
    try {
      const result = await engine.compileRender(diagram.source, options);
      reply.header('Cache-Control', 'no-cache');
      reply.header('X-Diagram-Name', encodeURIComponent(diagram.name));
      if (format === 'png') {
        const scale = options.scale ?? 1;
        const png = await svgToPng(result.svg, { scale });
        reply.header('Content-Type', 'image/png');
        return reply.send(png);
      }
      reply.header('Content-Type', 'image/svg+xml; charset=utf-8');
      return reply.send(result.svg);
    } catch (err) {
      if (err instanceof D2Error) {
        return reply.status(422).send({ ok: false, errors: parseD2Errors(err.message) });
      }
      throw err;
    }
  }

  // ── 静态前端（内嵌 dist/，即 exe 模式下的人机界面） ──────
  const hasAssets = Object.keys(DIST).length > 0;
  if (hasAssets) {
    app.get('/', async (_req, reply) => sendAsset(reply, 'index.html'));
    app.get('/index.html', async (_req, reply) => sendAsset(reply, 'index.html'));
    app.get('/favicon.ico', async (_req, reply) => sendAsset(reply, 'favicon.ico'));
    // 深链接：/d/{文件名} → 打开编辑器并直接载入这张图（前端解析路径）
    app.get('/d/:name', async (_req, reply) => sendAsset(reply, 'index.html'));
    app.get('/assets/*', async (req, reply) => {
      const file = (req.params as any)['*'] as string;
      return sendAsset(reply, `assets/${file}`);
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.status(404).send({ error: '接口不存在' });
    if (hasAssets) return sendNotFound(reply);
    return reply.status(404).send({ error: '接口不存在（静态前端未内嵌：请先 npm run build）' });
  });

  return app;
}

function sendAsset(reply: any, path: string) {
  const b64 = DIST[path];
  if (!b64) return sendNotFound(reply);
  reply.header('Content-Type', mimeOf(path));
  reply.header(
    'Cache-Control',
    path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
  );
  reply.header('X-Content-Type-Options', 'nosniff');
  return reply.send(b64ToBuffer(b64));
}

function sendNotFound(reply: any) {
  reply.header('Content-Type', 'text/html; charset=utf-8');
  reply.header('Cache-Control', 'no-cache');
  return reply.status(404).send(
    '<!doctype html><meta charset="utf-8"><title>404</title>' +
      '<body style="font:14px/1.6 system-ui;padding:40px">' +
      '<h1 style="font-size:18px">404</h1><p>这个页面不在 d2studio 里。</p>' +
      '<p><a href="/">回到编辑器</a></p>'
  );
}
