// 测试基础设施：断言、起服务、起 MCP、跑 CLI。
// 每个测试套件用独立的临时数据库和随机端口，互不干扰。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
export const bundle = join(backend, 'build', 'bundle.cjs');

let passed = 0;
let failed = 0;
const failures = [];

export function assert(cond, name, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.error(`  ✗ ${name}${detail ? '  —— ' + detail : ''}`);
  }
}

export function eq(actual, expected, name) {
  assert(actual === expected, name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

export function ok(value, name) {
  assert(Boolean(value), name, `实际值: ${JSON.stringify(value)}`);
}

export function summary() {
  console.log(`\n────────────────────────────`);
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failures.length) {
    console.error('失败清单：');
    for (const f of failures) console.error('  - ' + f);
  }
  process.exitCode = failed ? 1 : 0;
}

export function tmpDb(prefix = 'd2studio-test-') {
  return join(mkdtempSync(join(tmpdir(), prefix)), 'test.db');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(base, tries = 20) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  return false;
}

/** 起一个后端（端口 0 = 随机），从 banner 里解析实际地址，等健康检查通过。 */
export async function startServer({ db }) {
  const srv = spawn(process.execPath, [bundle, 'serve', '-p', '0', '--db', db], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(log);
    if (m) {
      const base = `http://127.0.0.1:${m[1]}`;
      if (await waitHealth(base)) return { base, stop: () => srv.kill() };
    }
    await sleep(200);
  }
  console.error('服务器未就绪，日志：\n' + log);
  srv.kill();
  throw new Error('server not ready');
}

/** 起一个 MCP 子进程（自动起路径），返回工具调用封装。 */
export async function startMcp({ db }) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle, 'mcp', '--db', db],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-harness', version: '0.0.0' });
  await client.connect(transport);
  return {
    listTools: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
    call: async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text),
    close: () => client.close(),
  };
}

/** 跑一个 CLI 子命令，返回 { code, stdout, stderr }。stdin 可选（render 用）。 */
export function runCli(args, stdin = undefined) {
  const r = spawnSync(process.execPath, [bundle, ...args], {
    encoding: 'utf8',
    input: stdin,
    timeout: 60000,
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
