// d2studio 后端入口：`serve`（默认，REST + 静态前端）和 `mcp`（MCP stdio 服务）。
// 与旧版 Rust 二进制的 CLI 保持兼容：-p / -H / --help / --version。

import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DiagramStore, normalizeName } from './db.js';
import { D2Engine, pickCompileOptions } from './d2-engine.js';
import { buildApp } from './api.js';
import { runMcpServer } from './mcp.js';
import { META } from './generated/embedded.js';
import { parseRenderArgs, runRender, RENDER_HELP } from './render-cli.js';
import { svgToPng } from './raster.js';
import { D2Error, parseD2Errors } from './errors.js';

const APP_VERSION = META.appVersion;
const DEFAULT_PORT = 8360;
const PORT_SCAN = 20;

const HELP = `D2 Studio —— 所见即所得的 D2 架构图编辑器（后端版）

启动后同时提供：
  · 编辑器网页（内嵌前端，浏览器打开即用）
  · REST API（图 CRUD / 渲染 / 导出），见 /api 下的接口
  · MCP 接口（给 AI 用）：d2studio mcp

用法:
    d2studio [serve] [-p 端口] [-H 地址] [--db 数据库文件]
    d2studio mcp [--api 后端地址] [--db 数据库文件]
    d2studio render [输入.d2] [-o 输出] [渲染选项...]   # D2 DSL → SVG/PNG（见 render --help）
    d2studio export <文件名> [-o 输出] [渲染选项...]    # 渲染图库里的文件
    d2studio list [--q 搜索] [--tag 标签]               # 列出图库文件

选项:
  -p, --port <端口>  监听端口 [默认: ${DEFAULT_PORT}]（被占用会自动往后找）
  -H, --host <地址>  监听地址 [默认: 127.0.0.1]
      --db <文件>     SQLite 数据库文件 [默认: 系统数据目录下的 d2studio.db]
      --api <地址>    mcp 模式要连的后端 [默认: 自动探测 http://127.0.0.1:${DEFAULT_PORT}]
  -h, --help         显示这份帮助
  -V, --version      显示版本号

REST 速览（文件名就是标识）:
  GET    /api/diagrams                    列表（?q= 搜索, ?tag= 过滤）
  POST   /api/diagrams/{文件名}           新建（重名 409）
  GET    /api/diagrams/{文件名}           详情（含源码）
  PUT    /api/diagrams/{文件名}           更新 / 改名（body 带 name）
  DELETE /api/diagrams/{文件名}           删除
  POST   /api/render                      {source|name, format: svg|png, ...}
  GET    /api/diagrams/{文件名}/export.svg|.png   导出图（直接看）

例子:
    d2studio                   在 127.0.0.1:8360 上打开
    d2studio -p 9000           换个端口
    d2studio -H 0.0.0.0        让同一局域网的其他设备也能访问
    d2studio mcp               启动 MCP 服务（背后走 REST；有 serve 就复用，没有就自己起一个）
    d2studio render 架构.d2 -o 架构.png --theme 200     # 渲染成 PNG
    d2studio export 电商下单流程 -o 电商.png            # 导出图库里的文件
    d2studio list                                       # 看图库有什么
`;

interface Cli {
  cmd: 'serve' | 'mcp';
  port: number;
  host: string;
  db: string | null;
  api: string | null;
}

function parseArgs(argv: string[]): Cli {
  const cli: Cli = { cmd: 'serve', port: DEFAULT_PORT, host: '127.0.0.1', db: null, api: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case 'serve':
      case 'mcp':
        cli.cmd = arg;
        break;
      case '-p':
      case '--port': {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 0 || value > 65535) {
          console.error('  参数错误：端口必须是 0~65535 的整数\n');
          process.exit(1);
        }
        cli.port = value;
        break;
      }
      case '-H':
      case '--host':
        cli.host = argv[++i] ?? '';
        break;
      case '--db':
        cli.db = argv[++i] ?? null;
        break;
      case '--api':
        cli.api = argv[++i] ?? null;
        break;
      case '-h':
      case '--help':
        console.log(HELP);
        process.exit(0);
        break;
      case '-V':
      case '--version':
        console.log(`d2studio ${APP_VERSION}`);
        process.exit(0);
        break;
      default:
        console.error(`  未知参数：${arg}\n`);
        console.error(HELP);
        process.exit(1);
    }
  }
  if (!cli.host) {
    console.error('  参数错误：--host 不能为空\n');
    process.exit(1);
  }
  return cli;
}

function defaultDbPath(): string {
  if (process.env.D2STUDIO_DB) return process.env.D2STUDIO_DB;
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'd2studio', 'd2studio.db');
}

function shownHost(host: string): string {
  return host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host;
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

function banner(cli: Cli, port: number, fellBack: boolean, url: string, dbPath: string) {
  console.log();
  console.log(`  D2 Studio  v${APP_VERSION}`);
  console.log('  ' + '─'.repeat(44));
  if (fellBack) {
    console.log(`  提示：端口 ${cli.port} 被占用，已改用 ${port}`);
    console.log();
  }
  if (!isLoopback(cli.host)) {
    console.log(`  注意：正在监听 ${cli.host}，同网络的其他设备也能访问。`);
    console.log();
  }
  console.log('  用浏览器打开这个地址：');
  console.log();
  console.log(`      ${url}`);
  console.log();
  console.log(`  图库数据库：${dbPath}`);
  console.log('  REST API：/api/...（见 --help）；AI 接口：d2studio mcp');
  console.log('  换端口用 -p，看全部参数用 --help。Ctrl+C 停止。');
  console.log();
}

async function serve(cli: Cli, store: DiagramStore, engine: D2Engine) {
  let lastError = '';
  let port = cli.port;
  for (let attempt = 0; attempt <= PORT_SCAN; attempt++) {
    const candidate = cli.port === 0 ? 0 : cli.port + attempt;
    try {
      const app = await buildApp({ store, engine, version: APP_VERSION });
      await app.listen({ port: candidate, host: cli.host });
      const actual = (app.server.address() as any)?.port ?? candidate;
      const url = `http://${shownHost(cli.host)}:${actual}/`;
      banner(cli, actual, cli.port !== 0 && actual !== cli.port, url, cli.db ?? defaultDbPath());
      return;
    } catch (err: any) {
      lastError = err?.message ?? String(err);
      if (candidate === 0) break; // 0 是系统随机端口，失败就是真失败
    }
  }
  console.error(`\n  启动失败：${cli.host}:${cli.port} —— ${lastError}\n`);
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);

  // list / export：对图库（SQLite）操作，参数独立
  if (argv[0] === 'list' || argv[0] === 'ls') {
    process.exitCode = await runList(argv.slice(1));
    return;
  }
  if (argv[0] === 'export') {
    process.exitCode = await runExport(argv.slice(1));
    return;
  }

  // render 子命令：参数独立（-o/--format/渲染选项），不进 serve/mcp 的参数解析
  if (argv[0] === 'render') {
    let parsed;
    try {
      parsed = parseRenderArgs(argv.slice(1));
    } catch (err) {
      console.error(`  参数错误：${(err as Error).message}\n`);
      console.error(RENDER_HELP);
      process.exit(1);
    }
    if (parsed.help) {
      console.log(RENDER_HELP);
      process.exit(0);
    }
    process.exitCode = await runRender(parsed.opts);
    return;
  }

  const cli = parseArgs(argv);
  if (cli.cmd === 'mcp') {
    const apiBase = await resolveApiBase(cli);
    await runMcpServer({ apiBase });
    return;
  }
  const dbPath = cli.db ?? defaultDbPath();
  const store = await DiagramStore.open(dbPath);
  const engine = new D2Engine();
  await serve(cli, store, engine);
}

/**
 * `d2studio list`：列出图库里的文件（名字 = 标识）。
 */
async function runList(argv: string[]): Promise<number> {
  let q: string | undefined;
  let tag: string | undefined;
  let db: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--q' || a === '--query') q = argv[++i];
    else if (a === '--tag') tag = argv[++i];
    else if (a === '--db') db = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('用法: d2studio list [--q 搜索] [--tag 标签] [--db 数据库]');
      return 0;
    } else {
      console.error(`  未知参数：${a}`);
      return 1;
    }
  }
  const store = await DiagramStore.open(db ?? defaultDbPath());
  const diagrams = store.list({ q, tag, includeSource: false });
  if (!diagrams.length) {
    console.log('（图库是空的）');
    return 0;
  }
  for (const d of diagrams) {
    const tags = d.tags?.length ? `  [${d.tags.join(', ')}]` : '';
    console.log(`${d.name}${tags}  ${d.updated_at.slice(0, 16).replace('T', ' ')}`);
  }
  return 0;
}

/**
 * `d2studio export <名字>`：按文件名把图库里的图渲染成 SVG / PNG。
 */
async function runExport(argv: string[]): Promise<number> {
  let name: string | null = null;
  let output: string | null = null;
  let format: 'svg' | 'png' | null = null;
  let stdout = false;
  let db: string | null = null;
  const compile: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-o':
      case '--output':
        output = argv[++i] ?? null;
        break;
      case '--format': {
        const v = (argv[++i] ?? '').toLowerCase();
        if (v !== 'svg' && v !== 'png') return fail(`--format 只支持 svg / png，收到：${v}`);
        format = v;
        break;
      }
      case '--stdout':
        stdout = true;
        break;
      case '--db':
        db = argv[++i] ?? null;
        break;
      case '--layout':
        compile.layout = argv[++i] ?? '';
        break;
      case '--theme':
        compile.themeID = Number(argv[++i]);
        break;
      case '--dark-theme':
        compile.darkThemeID = Number(argv[++i]);
        break;
      case '--sketch':
        compile.sketch = true;
        break;
      case '--center':
        compile.center = true;
        break;
      case '--pad':
        compile.pad = Number(argv[++i]);
        break;
      case '--scale':
        compile.scale = Number(argv[++i]);
        break;
      case '-h':
      case '--help':
        console.log(
          '用法: d2studio export <文件名> [-o 输出] [--format svg|png] [--layout] [--theme] [--scale] [--db 数据库]\n' +
            '     d2studio export 电商下单流程 -o 电商.png --scale 2'
        );
        return 0;
      default:
        if (a.startsWith('-')) return fail(`未知参数：${a}`);
        if (name !== null) return fail(`只能指定一个文件名：${name} 和 ${a}`);
        name = a;
    }
  }
  if (!name) return fail('需要指定图库里的文件名，例如：d2studio export 电商下单流程 -o 电商.png');
  const n = normalizeName(name);
  if (!n) return fail('文件名非法：不能为空、不能含 / 或 \\');
  const store = await DiagramStore.open(db ?? defaultDbPath());
  const diagram = store.get(n);
  if (!diagram) return fail(`文件「${name}」不存在（可用 d2studio list 查看）`);

  const engine = new D2Engine();
  const started = performance.now();
  try {
    const result = await engine.compileRender(diagram.source, pickCompileOptions(compile));
    const elapsed = Math.round(performance.now() - started);
    const fmt = format ?? (output?.toLowerCase().endsWith('.png') ? 'png' : 'svg');
    if (fmt === 'png') {
      const png = await svgToPng(result.svg, { scale: Number(compile.scale ?? 1) });
      if (stdout) process.stdout.write(png);
      else if (output) {
        writeFileSync(output, png);
        console.error(`  已写出 ${output}（${png.length} 字节，${elapsed}ms）`);
      } else {
        return fail('PNG 输出需要 -o 指定文件，或加 --stdout');
      }
    } else {
      if (stdout || !output) process.stdout.write(result.svg);
      else {
        writeFileSync(output, result.svg);
        console.error(`  已写出 ${output}（${Buffer.byteLength(result.svg)} 字节，${elapsed}ms）`);
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof D2Error) {
      console.error('  编译失败：');
      for (const issue of parseD2Errors(err.message)) console.error(`    ${issue.range ?? ''}${issue.errmsg}`);
      return 1;
    }
    throw err;
  }
}

function fail(message: string): number {
  console.error(`  ${message}`);
  return 1;
}

/**
 * MCP 模式的 apiBase：
 * 优先连运行中的后端（--api > D2STUDIO_API > 默认 8360）；都没有则在
 * 本进程起一个完整服务（随机端口），MCP 通过本地 HTTP 调它。
 */
async function resolveApiBase(cli: Cli): Promise<string> {
  const candidates = [cli.api, process.env.D2STUDIO_API, `http://127.0.0.1:${DEFAULT_PORT}`]
    .filter((x): x is string => !!x)
    .map((s) => s.replace(/\/+$/, ''));
  const seen = new Set<string>();
  for (const base of candidates) {
    if (seen.has(base)) continue;
    seen.add(base);
    try {
      const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        console.error(`[mcp] 已连接运行中的后端 ${base}`);
        return base;
      }
    } catch { /* 试下一个 */ }
  }
  console.error('[mcp] 未发现运行中的后端，正在本进程启动完整服务（随机端口）…');
  const store = await DiagramStore.open(cli.db ?? defaultDbPath());
  const engine = new D2Engine();
  const app = await buildApp({ store, engine, version: APP_VERSION });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as any)?.port ?? 0;
  const base = `http://127.0.0.1:${port}`;
  console.error(`[mcp] 内部服务已启动 ${base}（数据库：${cli.db ?? defaultDbPath()}）`);
  return base;
}

main().catch((err) => {
  console.error(`\n  启动失败：${err?.message ?? err}\n`);
  process.exit(1);
});
