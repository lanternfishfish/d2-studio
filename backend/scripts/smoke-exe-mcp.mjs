// 冒烟测试 exe 的 MCP 模式：直接启动 build/d2studio.exe mcp
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(backend, 'build', 'd2studio.exe');
const db = join(tmpdir(), 'd2studio-exe-mcp.db');

const transport = new StdioClientTransport({
  command: exe,
  args: ['mcp', '--db', db],
  stderr: 'pipe',
});
const client = new Client({ name: 'd2studio-exe-smoke', version: '0.0.0' });
await client.connect(transport);
console.log('✓ exe MCP 握手成功');

const { tools } = await client.listTools();
console.log('✓ 工具：' + tools.map((t) => t.name).join(', '));

const parse = (res) => JSON.parse(res.content[0].text);
let r = parse(await client.callTool({ name: 'diagram_create', arguments: { name: 'exe MCP 图', source: 'a -> b\nb -> c' } }));
const id = r.diagram.id;
console.log(`✓ create -> #${id}`);
r = parse(await client.callTool({ name: 'diagram_render', arguments: { id, themeID: 200 } }));
console.log(`✓ render -> ok=${r.ok} svg=${r.svg?.length}B ${r.durationMs}ms themeID=${r.renderOptions?.themeID}`);
r = parse(await client.callTool({ name: 'diagram_list', arguments: { query: 'exe' } }));
console.log(`✓ list -> ${r.diagrams.length} 张`);
r = parse(await client.callTool({ name: 'diagram_delete', arguments: { id } }));
console.log(`✓ delete -> ${r.deleted}`);

await client.close();
console.log('\nexe MCP 冒烟测试通过');
process.exit(0);
