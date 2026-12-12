// MCP（Model Context Protocol）服务：stdio 传输，供 DSH / Claude / Cursor 等
// AI 工具调用。暴露：图的 CRUD + 渲染（写 D2 码 → 出 SVG → 看错误 → 改）。
//
// 用法：`d2studio mcp`。注意：MCP 用 stdout 走协议，任何日志都写 stderr。

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { DiagramStore, type DiagramInput } from './db.js';
import { D2Engine, D2Error, pickCompileOptions } from './d2-engine.js';
import { parseD2Errors } from './errors.js';

export interface McpOptions {
  store: DiagramStore;
  engine: D2Engine;
}

function text(content: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(content, null, 2) }] };
}

function idOf(args: any): number {
  const id = Number(args?.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new McpError(ErrorCode.InvalidParams, 'id 必须是正整数');
  }
  return id;
}

function patchOf(args: any): DiagramInput {
  const patch: Record<string, unknown> = {};
  for (const key of ['name', 'description', 'source', 'theme'] as const) {
    if (typeof args?.[key] === 'string') patch[key] = args[key];
  }
  if (args?.theme === null) patch.theme = null;
  if (Array.isArray(args?.tags)) patch.tags = args.tags.map(String);
  return patch;
}

export async function runMcpServer(opts: McpOptions): Promise<void> {
  const { store, engine } = opts;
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
          const diagrams = store.list({
            q: typeof args?.query === 'string' && args.query ? args.query : undefined,
            tag: typeof args?.tag === 'string' && args.tag ? args.tag : undefined,
            includeSource: args?.includeSource === true,
          });
          return text({ diagrams });
        }
        case 'diagram_get': {
          const diagram = store.get(idOf(args));
          if (!diagram) throw new McpError(ErrorCode.InvalidParams, '图不存在');
          return text({ diagram });
        }
        case 'diagram_create': {
          if (typeof args?.source !== 'string') {
            throw new McpError(ErrorCode.InvalidParams, 'source 是必填的 D2 源码');
          }
          const diagram = store.create({
            name: typeof args.name === 'string' ? args.name : undefined,
            description: typeof args.description === 'string' ? args.description : undefined,
            tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
            source: args.source,
          });
          return text({ diagram });
        }
        case 'diagram_update': {
          const id = idOf(args);
          const diagram = store.update(id, patchOf(args));
          if (!diagram) throw new McpError(ErrorCode.InvalidParams, '图不存在');
          return text({ diagram });
        }
        case 'diagram_delete': {
          const ok = store.delete(idOf(args));
          if (!ok) throw new McpError(ErrorCode.InvalidParams, '图不存在');
          return text({ deleted: true });
        }
        case 'diagram_render': {
          let source: string;
          if (typeof args?.source === 'string' && args.source.trim()) {
            source = args.source;
          } else if (args?.id !== undefined) {
            const diagram = store.get(idOf(args));
            if (!diagram) throw new McpError(ErrorCode.InvalidParams, '图不存在');
            source = diagram.source;
          } else {
            throw new McpError(ErrorCode.InvalidParams, '需要提供 source 或 id');
          }
          const options = pickCompileOptions((args ?? {}) as Record<string, unknown>);
          try {
            const started = performance.now();
            const result = await engine.compileRender(source, options);
            return text({
              ok: true,
              svg: result.svg,
              renderOptions: result.renderOptions,
              durationMs: Math.round(performance.now() - started),
            });
          } catch (err) {
            if (err instanceof D2Error) {
              return text({ ok: false, errors: parseD2Errors(err.message) });
            }
            throw err;
          }
        }
        default:
          throw new McpError(ErrorCode.MethodNotFound, `未知工具：${name}`);
      }
    } catch (err) {
      if (err instanceof McpError) throw err;
      throw new McpError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // connect 之后进程活着等 stdin 消息；这里挂住即可
  await new Promise<void>(() => {});
}
