// 冒烟测试：起一个 MCP stdio 子进程，走真实握手，把工具全调一遍（按文件名操作）。
// 用法：node scripts/smoke-test.mjs [数据库路径]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = process.argv[2] ?? join(tmpdir(), 'd2studio-smoke.db');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(backend, 'build', 'bundle.cjs'), 'mcp', '--db', db],
  cwd: backend,
  stderr: 'pipe',
});
const client = new Client({ name: 'd2studio-smoke', version: '0.0.0' });
await client.connect(transport);
console.log('✓ MCP 握手成功');

const { tools } = await client.listTools();
console.log('✓ 工具列表：' + tools.map((t) => t.name).join(', '));

const parse = (res) => JSON.parse(res.content[0].text);
const RUN = '-' + Date.now().toString(36);

let r = parse(await client.callTool({ name: 'diagram_create', arguments: { name: 'MCP 测试图' + RUN, tags: ['mcp'], source: 'a -> b\nb -> c: 连线' } }));
const name = r.diagram.name;
console.log(`✓ diagram_create -> ${name}`);

r = parse(await client.callTool({ name: 'diagram_list', arguments: {} }));
console.log(`✓ diagram_list -> ${r.diagrams.length} 个文件`);

r = parse(await client.callTool({ name: 'diagram_get', arguments: { name } }));
console.log(`✓ diagram_get -> source=${JSON.stringify(r.diagram.source)}`);

r = parse(await client.callTool({ name: 'diagram_update', arguments: { name, description: '更新描述', tags: ['mcp', 'v2'] } }));
console.log(`✓ diagram_update -> description=${r.diagram.description} tags=${r.diagram.tags.join(',')}`);

r = parse(await client.callTool({ name: 'diagram_rename', arguments: { name, newName: 'MCP 改名' + RUN } }));
console.log(`✓ diagram_rename -> ${r.diagram.name}`);
const name2 = r.diagram.name;

r = parse(await client.callTool({ name: 'diagram_render', arguments: { name: name2 } }));
console.log(`✓ diagram_render(名字) -> ok=${r.ok} svgBytes=${r.svg?.length} ${r.durationMs}ms`);

r = parse(await client.callTool({ name: 'diagram_render', arguments: { source: 'x -> {', format: 'png' } }));
console.log(`✓ diagram_render(错误源码) -> ok=${r.ok} errors=${r.errors?.length ?? 0} 条 range=${r.errors?.[0]?.range}`);

r = parse(await client.callTool({ name: 'diagram_export', arguments: { name: name2 } }));
console.log(`✓ diagram_export -> ${r.url}`);

r = parse(await client.callTool({ name: 'diagram_delete', arguments: { name: name2 } }));
console.log(`✓ diagram_delete -> deleted=${r.deleted}`);

await client.close();
console.log('\nMCP 冒烟测试全部通过');
process.exit(0);
