// 把后端打成单个 exe（Node SEA，Single Executable Application）：
//   1. esbuild 把 src/ 和全部依赖打成单个 CJS bundle（D2 引擎 + dist/ 已在里面）
//   2. node --experimental-sea-config 生成 blob
//   3. 复制 node.exe，用 postject 把 blob 注入 → build/d2studio.exe
//
// 产物是零外部文件的单文件程序：前端 + REST + MCP + SQLite + D2 渲染全在里面。

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(backend, 'build');
const bundleFile = join(buildDir, 'bundle.cjs');
const blobFile = join(buildDir, 'sea-prep.blob');
const seaConfig = join(buildDir, 'sea-config.json');
// 可用 D2STUDIO_EXE_OUT 覆盖输出名（比如跑测试时不想动正在运行的 d2studio.exe）
const exeOut = process.env.D2STUDIO_EXE_OUT || join(buildDir, 'd2studio.exe');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

mkdirSync(buildDir, { recursive: true });

console.log('[build-exe] 1/4 esbuild bundle...');
await esbuild.build({
  entryPoints: [join(backend, 'src', 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  outfile: bundleFile,
  logLevel: 'warning',
  sourcemap: false,
});
console.log(`[build-exe] bundle 完成：${(statSync(bundleFile).size / 1024 / 1024).toFixed(1)} MB`);

console.log('[build-exe] 2/4 生成 SEA blob...');
const config = {
  main: bundleFile,
  output: blobFile,
  disableExperimentalSEAWarning: true,
};
writeJson(seaConfig, config);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

console.log('[build-exe] 3/4 复制 node.exe 并注入 blob...');
const nodeExe = process.execPath;
copyFileSync(nodeExe, exeOut);

const postjectCli = join(backend, 'node_modules', 'postject', 'dist', 'cli.js');
execFileSync(process.execPath, [postjectCli, exeOut, 'NODE_SEA_BLOB', blobFile, '--sentinel-fuse', FUSE], {
  stdio: 'inherit',
});

console.log('[build-exe] 4/4 完成！');
console.log(`  产物：${exeOut}`);
console.log(`  大小：${(statSync(exeOut).size / 1024 / 1024).toFixed(1)} MB`);

function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2));
}
