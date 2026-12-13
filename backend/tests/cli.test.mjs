// CLI 测试：list / export / render（SVG、PNG、stdin、退出码）、版本、帮助。
import { eq, ok, runCli, tmpDb, bundle } from './harness.mjs';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export async function cliTests() {
  console.log('\n【CLI】');
  const db = tmpDb('d2studio-cli-');
  const outSvg = join(tmpdir(), `cli-out-${Date.now()}.svg`);
  const outPng = join(tmpdir(), `cli-out-${Date.now()}.png`);

  // CLI 没有「建文件」子命令，先用一个短命 serve 通过 REST 往库里放一个文件
  const srv = spawn(process.execPath, [bundle, 'serve', '-p', '0', '--db', db], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
  let base = null;
  for (let i = 0; i < 60 && !base; i++) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(log);
    if (m) base = `http://127.0.0.1:${m[1]}`;
    else await new Promise((r) => setTimeout(r, 200));
  }
  if (!base) {
    srv.kill();
    throw new Error('CLI 测试的临时服务器没起来');
  }
  await fetch(`${base}/api/diagrams/${encodeURIComponent('CLI 测试图')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: '用户 -> 网关 -> 服务' }),
  });

  try {
    // —— list ——
    let r = runCli(['list', '--db', db]);
    eq(r.code, 0, 'list 退出码 0');
    ok(r.stdout.includes('CLI 测试图'), 'list 列出文件名');

    r = runCli(['list', '--q', '不存在的东西', '--db', db]);
    eq(r.code, 0, 'list 搜索无结果退出码 0');
    ok(r.stdout.length === 0 || r.stdout.includes('图库是空的'), 'list 空结果');

    // —— export SVG / PNG ——
    r = runCli(['export', 'CLI 测试图', '-o', outSvg, '--db', db]);
    eq(r.code, 0, 'export svg 退出码 0');
    ok(readFileSync(outSvg, 'utf8').includes('<svg'), 'export 产出 SVG');

    r = runCli(['export', 'CLI 测试图', '-o', outPng, '--db', db]);
    eq(r.code, 0, 'export png 退出码 0');
    const png = readFileSync(outPng);
    ok(png[0] === 0x89 && png[1] === 0x50, 'export 产出 PNG（魔数）');

    r = runCli(['export', '不存在的图', '-o', outSvg, '--db', db]);
    eq(r.code, 1, 'export 不存在的文件退出码 1');

    // —— render（stdin → stdout，SVG） ——
    r = runCli(['render', '--stdout'], 'a -> b\n');
    eq(r.code, 0, 'render stdin 退出码 0');
    ok(r.stdout.includes('<svg'), 'render 输出 SVG 到 stdout');

    r = runCli(['render', '--stdout'], 'a -> {\n');
    eq(r.code, 1, 'render 编译失败退出码 1');
    ok(r.stderr.includes('编译失败'), 'render 错误信息到 stderr');

    r = runCli(['render', '-'], '');
    eq(r.code, 2, 'render 空输入退出码 2');

    // —— 版本 / 帮助 ——
    r = runCli(['--version']);
    eq(r.code, 0, '--version 退出码 0');
    ok(r.stdout.includes('d2studio'), '--version 输出');

    r = runCli(['--help']);
    eq(r.code, 0, '--help 退出码 0');

    r = runCli(['nonsense']);
    eq(r.code, 1, '未知参数退出码 1');
  } finally {
    srv.kill();
  }
}
