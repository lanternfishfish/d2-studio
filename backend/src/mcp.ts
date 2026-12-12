// MCP（Model Context Protocol）服务：stdio 传输，供 DSH / Claude / Cursor 等
// AI 工具调用。暴露：图的 CRUD + 渲染（写 D2 码 → 出 SVG → 看错误 → 改）。
//
// 实现：MCP 是 REST API 的**薄客户端**——所有工具背后都是对
// `{apiBase}/api/*` 的 HTTP 调用（apiBase 由 main.ts 解析：优先连运行中的
// serve，没有则在本进程自动起一个完整服务）。业务逻辑只在 REST 里有一份。
//
// 用法：`d2studio mcp [--api http://127.0.0.1:8360]`。
// 注意：MCP 用 stdout 走协议，任何日志都写 stderr。

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';

export interface McpOptions {
  apiBase: string; // 例如 http://127.0.0.1:8360
}

function text(content: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(content, null, 2) }] };
}

/** 调 REST。非 2xx 抛错，错误对象带 status 和 body，便于上层区分编译错误。 */
async function apiFetch(apiBase: string, path: string, init?: RequestInit): Promise<any> {
  // 只有带 body 时才设 Content-Type：DELETE 这类空 body 请求带上 json 头，
  // Fastify 会报 400（Body cannot be empty when content-type is set to application/json）
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(apiBase + path, { ...init, headers });
  if (res.status === 204) return null;
  let body: any = null;
  try {
    body = await res.json();
  } catch { /* 非 JSON */ }
  if (!res.ok) {
    const detail = body?.error || (Array.isArray(body?.errors) ? JSON.stringify(body.errors) : String(body ?? `HTTP ${res.status}`));
    const err: any = new Error(detail);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function idOf(args: any): number {
  const id = Number(args?.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new McpError(ErrorCode.InvalidParams, 'id 必须是正整数');
  }
  return id;
}

function asError(err: unknown): McpError {
  if (err instanceof McpError) return err;
  const e = err as any;
  const message = e?.message || String(err);
  const status = Number(e?.status);
  if (status === 400 || status === 404 || status === 413) {
    return new McpError(ErrorCode.InvalidParams, message);
  }
  return new McpError(ErrorCode.InternalError, message);
}

export async function runMcpServer(opts: McpOptions): Promise<void> {
  const { apiBase } = opts;
  const server = new Server(
    { name: 'd2studio', version: '0.2.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'diagram_list',
        description: '列出图库里的所有图（不含源码，除非 includeSource=true）。',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '按名称/描述/源码模糊搜索' },
            tag: { type: 'string', description: '按标签过滤' },
            includeSource: { type: 'boolean', description: '是否带上源码' },
          },
        },
      },
      {
        name: 'diagram_get',
        description: '取一张图的完整信息（含源码）。',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'integer', description: '图 id' } },
          required: ['id'],
        },
      },
      {
        name: 'diagram_create',
        description: '新建一张图并存入图库。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '图名（不填自动生成）' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            source: { type: 'string', description: 'D2 源码' },
          },
          required: ['source'],
        },
      },
      {
        name: 'diagram_update',
        description: '更新一张图的字段（只更新提供的字段）。',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            source: { type: 'string' },
            theme: { type: ['string', 'null'] },
          },
          required: ['id'],
        },
      },
      {
        name: 'diagram_delete',
        description: '删除一张图。',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'integer' } },
          required: ['id'],
        },
      },
      {
        name: 'diagram_render',
        description:
          '把 D2 源码渲染成 SVG（也可以用 id 渲染图库里已存的图）。编译失败时返回 errors 列表（每条带 range 和 errmsg），可以据此修改源码再试。',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'D2 源码（与 id 二选一，优先用 source）' },
            id: { type: 'integer', description: '图库里的图 id' },
            layout: { type: 'string', enum: ['dagre', 'elk'], description: '布局引擎' },
            themeID: { type: 'integer', description: '主题 id（0~299+）' },
            darkThemeID: { type: 'integer' },
            sketch: { type: 'boolean' },
            center: { type: 'boolean' },
            pad: { type: 'integer' },
            scale: { type: 'number' },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      switch (name) {
        case 'diagram_list': {
          const params = new URLSearchParams();
          if (typeof args?.query === 'string' && args.query) params.set('q', args.query);
          if (typeof args?.tag === 'string' && args.tag) params.set('tag', args.tag);
          if (args?.includeSource === true) params.set('include', 'source');
          const qs = params.toString();
          const { diagrams } = await apiFetch(apiBase, `/api/diagrams${qs ? '?' + qs : ''}`);
          return text({ diagrams });
        }
        case 'diagram_get': {
          const id = idOf(args);
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${id}`);
          return text({ diagram });
        }
        case 'diagram_create': {
          if (typeof args?.source !== 'string') {
            throw new McpError(ErrorCode.InvalidParams, 'source 是必填的 D2 源码');
          }
          const { diagram } = await apiFetch(apiBase, '/api/diagrams', {
            method: 'POST',
            body: JSON.stringify({
              name: typeof args.name === 'string' ? args.name : undefined,
              description: typeof args.description === 'string' ? args.description : undefined,
              tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
              source: args.source,
            }),
          });
          return text({ diagram });
        }
        case 'diagram_update': {
          const id = idOf(args);
          const patch: Record<string, unknown> = {};
          for (const key of ['name', 'description', 'source'] as const) {
            if (typeof args?.[key] === 'string') patch[key] = args[key];
          }
          if (args?.theme === null) patch.theme = null;
          if (Array.isArray(args?.tags)) patch.tags = args.tags.map(String);
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${id}`, {
            method: 'PUT',
            body: JSON.stringify(patch),
          });
          return text({ diagram });
        }
        case 'diagram_delete': {
          const id = idOf(args);
          await apiFetch(apiBase, `/api/diagrams/${id}`, { method: 'DELETE' });
          return text({ deleted: true });
        }
        case 'diagram_render': {
          let source: string;
          if (typeof args?.source === 'string' && args.source.trim()) {
            source = args.source;
          } else if (args?.id !== undefined) {
            const id = idOf(args);
            const { diagram } = await apiFetch(apiBase, `/api/diagrams/${id}`);
            source = diagram.source;
          } else {
            throw new McpError(ErrorCode.InvalidParams, '需要提供 source 或 id');
          }
          const payload: Record<string, unknown> = { source };
          for (const key of ['layout', 'themeID', 'darkThemeID', 'sketch', 'center', 'pad', 'scale'] as const) {
            if (args?.[key] !== undefined && args[key] !== null && args[key] !== '') payload[key] = args[key];
          }
          const result = await apiFetch(apiBase, '/api/render', { method: 'POST', body: JSON.stringify(payload) });
          return text(result);
        }
        default:
          throw new McpError(ErrorCode.MethodNotFound, `未知工具：${name}`);
      }
    } catch (err) {
      // 渲染编译失败（REST 422）不是服务器错误：把 errors 原样给 AI 看
      const e = err as any;
      if (e?.status === 422 && Array.isArray(e?.body?.errors)) {
        return text({ ok: false, errors: e.body.errors });
      }
      throw asError(err);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // connect 之后进程活着等 stdin 消息；这里挂住即可
  await new Promise<void>(() => {});
}
