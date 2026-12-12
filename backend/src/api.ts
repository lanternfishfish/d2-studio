// REST API：图的 CRUD、渲染、导出，以及生产模式下的静态前端托管。
//
// 约定：
// - 所有 /api 响应允许跨域（方便本地工具直接调）。
// - 渲染选项沿用「跟随源码」语义：请求里没给的字段不传给引擎（AGENTS.md 坑 2）。
// - 编译失败返回 422 + 结构化 errors，而不是 500。

import Fastify, { type FastifyInstance } from 'fastify';
import { DiagramStore } from './db.js';
import { D2Engine, D2Error, pickCompileOptions } from './d2-engine.js';
import { parseD2Errors } from './errors.js';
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

  // ── 图的 CRUD ────────────────────────────────────────────
  app.get('/api/diagrams', async (req) => {
    const query = (req.query ?? {}) as Record<string, string>;
    const diagrams = store.list({
      q: query.q || undefined,
      tag: query.tag || undefined,
      includeSource: query.include === 'source',
    });
    return { diagrams };
  });

  app.post('/api/diagrams', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, any>;
    if (typeof body.source === 'string' && body.source.length > 1_000_000) {
      return reply.status(413).send({ error: 'source 太大（上限 1MB）' });
    }
    const diagram = store.create({
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      theme: typeof body.theme === 'string' ? body.theme : undefined,
    });
    return reply.status(201).send({ diagram });
  });

  app.get('/api/diagrams/:id', async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: 'id 必须是正整数' });
    const diagram = store.get(id);
    if (!diagram) return reply.status(404).send({ error: '图不存在' });
    return { diagram };
  });

  app.put('/api/diagrams/:id', async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: 'id 必须是正整数' });
    const body = (req.body ?? {}) as Record<string, any>;
    const patch: Record<string, unknown> = {};
    if (typeof body.name === 'string') patch.name = body.name;
    if (typeof body.description === 'string') patch.description = body.description;
    if (Array.isArray(body.tags)) patch.tags = body.tags.map(String);
    if (typeof body.source === 'string') patch.source = body.source;
    if (typeof body.theme === 'string' || body.theme === null) patch.theme = body.theme;
    const diagram = store.update(id, patch as any);
    if (!diagram) return reply.status(404).send({ error: '图不存在' });
    return { diagram };
  });

  app.delete('/api/diagrams/:id', async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: 'id 必须是正整数' });
    const ok = store.delete(id);
    if (!ok) return reply.status(404).send({ error: '图不存在' });
    return reply.status(204).send();
  });

  // ── 渲染（给 AI / 脚本用：写码 → 出图） ──────────────────
  app.post('/api/render', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, any>;
    const source = typeof body.source === 'string' ? body.source : '';
    if (!source.trim()) return reply.status(400).send({ error: 'source 不能为空' });
    const options = pickCompileOptions(body);
    try {
      const started = performance.now();
      const result = await engine.compileRender(source, options);
      const durationMs = Math.round(performance.now() - started);
      return {
        ok: true,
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
  app.get('/api/diagrams/:id/export.svg', async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: 'id 必须是正整数' });
    const diagram = store.get(id);
    if (!diagram) return reply.status(404).send({ error: '图不存在' });
    const options = pickCompileOptions((req.query ?? {}) as Record<string, unknown>);
    try {
      const result = await engine.compileRender(diagram.source, options);
      reply.header('Content-Type', 'image/svg+xml; charset=utf-8');
      reply.header('Cache-Control', 'no-cache');
      reply.header('X-Diagram-Name', encodeURIComponent(diagram.name));
      return reply.send(result.svg);
    } catch (err) {
      if (err instanceof D2Error) {
        return reply.status(422).send({ ok: false, errors: parseD2Errors(err.message) });
      }
      throw err;
    }
  });

  // ── 静态前端（内嵌 dist/，即 exe 模式下的人机界面） ──────
  const hasAssets = Object.keys(DIST).length > 0;
  if (hasAssets) {
    app.get('/', async (_req, reply) => sendAsset(reply, 'index.html'));
    app.get('/index.html', async (_req, reply) => sendAsset(reply, 'index.html'));
    app.get('/favicon.ico', async (_req, reply) => sendAsset(reply, 'favicon.ico'));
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
