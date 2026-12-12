// 生成 src/generated/embedded.ts：把 D2 引擎运行时（wasm_exec.js / elk.js /
// setup.js / d2.wasm，约 26MB）和前端产物 dist/（约 9MB）全部 base64 内嵌，
// 使后端可以打成零外部文件的单文件 exe。内容不变时跳过（增量构建）。
//
// 注意：需要先在仓库根目录 `npm install`（d2 包在这里）并 `npm run build`（dist 在这里）。

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(backend, '..');
const outFile = join(backend, 'src', 'generated', 'embedded.ts');

const D2_DIR = join(root, 'node_modules', '@terrastruct', 'd2', 'dist', 'node-esm');
const DIST_DIR = join(root, 'dist');
const RESVG_DIR = join(backend, 'node_modules', '@resvg', 'resvg-wasm');

function b64(file) {
  return readFileSync(file).toString('base64');
}

function collectFiles(dir, prefix = '') {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(out, collectFiles(full, rel));
    } else if (entry.isFile()) {
      out[rel] = full;
    }
  }
  return out;
}

function hashOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function build() {
  const missing = [];
  const runtime = {};
  for (const key of ['wasm_exec.js', 'elk.js', 'setup.js', 'd2.wasm']) {
    const file = join(D2_DIR, key);
    if (!existsSync(file)) missing.push(`node_modules/@terrastruct/d2/dist/node-esm/${key}`);
    else runtime[key] = b64(file);
  }

  const dist = {};
  for (const [rel, file] of Object.entries(collectFiles(DIST_DIR))) {
    dist[rel] = b64(file);
  }

  // resvg（SVG → PNG 栅格化）的 WASM 版：胶水是纯 JS（无 import），可以内嵌
  const resvg = {};
  for (const key of ['index.mjs', 'index_bg.wasm']) {
    const file = join(RESVG_DIR, key);
    if (!existsSync(file)) missing.push(`backend/node_modules/@resvg/resvg-wasm/${key}`);
    else resvg[key] = b64(file);
  }

  if (missing.length) {
    console.error('[embed-assets] 缺少 D2 引擎文件，请先在仓库根目录 npm install：');
    for (const m of missing) console.error('  ' + m);
    process.exit(1);
  }

  const d2Version = readFileSync(join(root, 'node_modules', '@terrastruct', 'd2', 'package.json'), 'utf8');
  const appVersion = JSON.parse(readFileSync(join(backend, 'package.json'), 'utf8')).version;

  const runtimeObj = {
    wasmExec: runtime['wasm_exec.js'],
    elkJs: runtime['elk.js'],
    setupJs: runtime['setup.js'],
    wasmB64: runtime['d2.wasm'],
  };
  const meta = {
    appVersion,
    d2Version: JSON.parse(d2Version).version,
    distFiles: Object.keys(dist).length,
  };
  const payload = JSON.stringify({ runtime: runtimeObj, resvg, dist, meta });
  const sourceHash = hashOf(payload);

  const content =
    '// 本文件由 scripts/embed-assets.mjs 自动生成，不要手改。\n' +
    '// 内容：D2 引擎运行时 + resvg（SVG→PNG）+ 前端 dist/ 产物（base64 内嵌），供单文件 exe 使用。\n' +
    '// sourceHash: ' +
    sourceHash +
    '\n' +
    `export const D2_RUNTIME = ${JSON.stringify(runtimeObj)};\n` +
    `export const RESVG = ${JSON.stringify({ glue: resvg['index.mjs'], wasmB64: resvg['index_bg.wasm'] })};\n` +
    `export const DIST = ${JSON.stringify(dist)};\n` +
    `export const META = ${JSON.stringify({ ...meta, sourceHash, generatedAt: new Date().toISOString() })};\n`;

  return { content, sourceHash, distCount: Object.keys(dist).length };
}

const { content, sourceHash, distCount } = build();

const old = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
const oldHash = (old.match(/sourceHash: ([0-9a-f]+)/) || [])[1];
if (oldHash === sourceHash) {
  console.log('[embed-assets] 内容未变，跳过生成');
} else {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, content);
  console.log(`[embed-assets] 已生成 embedded.ts：${(content.length / 1024 / 1024).toFixed(1)} MB（dist ${distCount} 个文件）`);
}
