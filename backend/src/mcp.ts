// MCP（Model Context Protocol）服务：stdio 传输，供 DSH / Claude / Cursor 等
// AI 工具调用。图库以「文件名」为标识——agent 直接按名字操作，不用先查 id。
//
// 工具：diagram_list / create / get / update / rename / delete / render / export
//   render 支持 format: 'svg'|'png'（png 返回 base64）；export 返回人类可打开的 URL
//
// 实现：MCP 是 REST API 的**薄客户端**——所有工具背后都是对 {apiBase}/api/*
// 的 HTTP 调用（apiBase 由 main.ts 解析：优先连运行中的 serve，没有则自动起一个）。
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

function nameOf(args: any): string {
  if (typeof args?.name !== 'string' || !args.name.trim()) {
    throw new McpError(ErrorCode.InvalidParams, 'name 是必填的文件名');
  }
  return args.name.trim();
}

function asError(err: unknown): McpError {
  if (err instanceof McpError) return err;
  const e = err as any;
  const message = e?.message || String(err);
  const status = Number(e?.status);
  if (status === 400 || status === 404 || status === 409 || status === 413) {
    return new McpError(ErrorCode.InvalidParams, message);
  }
  return new McpError(ErrorCode.InternalError, message);
}

export async function runMcpServer(opts: McpOptions): Promise<void> {
  const { apiBase } = opts;
  const server = new Server(
    { name: 'd2studio', version: '0.3.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'diagram_list',
        description: '列出图库里的文件（不含源码，除非 includeSource=true）。',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '按文件名/描述/源码模糊搜索' },
            tag: { type: 'string', description: '按标签过滤' },
            includeSource: { type: 'boolean', description: '是否带上源码' },
          },
        },
      },
      {
        name: 'diagram_get',
        description: '读取一个文件的完整内容（含源码）。',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string', description: '文件名' } },
          required: ['name'],
        },
      },
      {
        name: 'diagram_create',
        description: '新建一个文件（重名会失败）。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '文件名（唯一标识，不能含 / 或 \\）' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            source: { type: 'string', description: 'D2 源码' },
          },
          required: ['name'],
        },
      },
      {
        name: 'diagram_update',
        description: '更新一个文件的内容/元数据（只更新提供的字段；含 newName 时改名）。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '当前文件名' },
            newName: { type: 'string', description: '改名后的文件名（可选）' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            source: { type: 'string' },
            theme: { type: ['string', 'null'] },
          },
          required: ['name'],
        },
      },
      {
        name: 'diagram_rename',
        description: '给文件改名（新名字不能与现有文件重名）。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '当前文件名' },
            newName: { type: 'string', description: '新文件名' },
          },
          required: ['name', 'newName'],
        },
      },
      {
        name: 'diagram_delete',
        description: '删除一个文件。',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      },
      {
        name: 'diagram_render',
        description:
          '把 D2 源码渲染成 SVG 或 PNG（也可以用 name 渲染图库里的文件）。' +
          '编译失败时返回 errors 列表（每条带 range 和 errmsg），可以据此修改源码再试。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '图库里的文件名（与 source 二选一，优先用 source）' },
            source: { type: 'string', description: 'D2 源码' },
            format: { type: 'string', enum: ['svg', 'png'], description: '输出格式，默认 svg；png 返回 base64' },
            layout: { type: 'string', enum: ['dagre', 'elk'], description: '布局引擎' },
            themeID: { type: 'integer', description: '主题 id（0~299+）' },
            darkThemeID: { type: 'integer' },
            sketch: { type: 'boolean' },
            center: { type: 'boolean' },
            pad: { type: 'integer' },
            scale: { type: 'number', description: 'PNG 放大倍数' },
          },
        },
      },
      {
        name: 'diagram_export',
        description:
          '生成分享链接：url 是渲染图（SVG/PNG，浏览器直接打开）；editorUrl 是编辑器深链接（打开即载入这张图，可发给用户配合协作）。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '图库里的文件名' },
            format: { type: 'string', enum: ['svg', 'png'], description: '默认 svg' },
            themeID: { type: 'integer' },
            layout: { type: 'string', enum: ['dagre', 'elk'] },
          },
          required: ['name'],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const enc = (s: string) => encodeURIComponent(s);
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
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${enc(nameOf(args))}`);
          return text({ diagram });
        }
        case 'diagram_create': {
          const n = nameOf(args);
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${enc(n)}`, {
            method: 'POST',
            body: JSON.stringify({
              description: typeof args.description === 'string' ? args.description : undefined,
              tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
              source: typeof args.source === 'string' ? args.source : undefined,
            }),
          });
          return text({ diagram });
        }
        case 'diagram_update': {
          const n = nameOf(args);
          const patch: Record<string, unknown> = {};
          if (typeof args?.newName === 'string') patch.name = args.newName;
          if (typeof args?.description === 'string') patch.description = args.description;
          if (typeof args?.source === 'string') patch.source = args.source;
          if (args?.theme === null) patch.theme = null;
          if (Array.isArray(args?.tags)) patch.tags = args.tags.map(String);
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${enc(n)}`, {
            method: 'PUT',
            body: JSON.stringify(patch),
          });
          return text({ diagram });
        }
        case 'diagram_rename': {
          const n = nameOf(args);
          if (typeof args?.newName !== 'string' || !args.newName.trim()) {
            throw new McpError(ErrorCode.InvalidParams, 'newName 是必填的新文件名');
          }
          const { diagram } = await apiFetch(apiBase, `/api/diagrams/${enc(n)}`, {
            method: 'PUT',
            body: JSON.stringify({ name: args.newName.trim() }),
          });
          return text({ diagram });
        }
        case 'diagram_delete': {
          await apiFetch(apiBase, `/api/diagrams/${enc(nameOf(args))}`, { method: 'DELETE' });
          return text({ deleted: true });
        }
        case 'diagram_render': {
          const payload: Record<string, unknown> = {};
          if (typeof args?.source === 'string' && args.source.trim()) {
            payload.source = args.source;
          } else {
            payload.name = nameOf(args);
          }
          payload.format = args?.format === 'png' ? 'png' : 'svg';
          for (const key of ['layout', 'themeID', 'darkThemeID', 'sketch', 'center', 'pad', 'scale'] as const) {
            if (args?.[key] !== undefined && args[key] !== null && args[key] !== '') payload[key] = args[key];
          }
          const result = await apiFetch(apiBase, '/api/render', { method: 'POST', body: JSON.stringify(payload) });
          return text(result);
        }
        case 'diagram_export': {
          const n = nameOf(args);
          const format = args?.format === 'png' ? 'png' : 'svg';
          const q = new URLSearchParams();
          for (const key of ['themeID', 'layout'] as const) {
            if (args?.[key] !== undefined && args[key] !== null && args[key] !== '') q.set(key, String(args[key]));
          }
          const qs = q.toString();
          const imageUrl = `${apiBase}/api/diagrams/${enc(n)}/export.${format}${qs ? '?' + qs : ''}`;
          // editorUrl：在浏览器里打开编辑器并直接载入这张图（人机协作时直接发给用户）
          const editorUrl = `${apiBase}/d/${enc(n)}`;
          return text({ url: imageUrl, editorUrl });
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
