// MCP 工具测试：8 个工具按文件名操作、PNG 渲染、导出链接、编译错误。
import { eq, ok, tmpDb, startMcp } from './harness.mjs';

export async function mcpTests() {
  console.log('\n【MCP】');
  const db = tmpDb('d2studio-mcp-');
  const mcp = await startMcp({ db });
  try {
    const tools = await mcp.listTools();
    const expected = [
      'diagram_create',
      'diagram_delete',
      'diagram_export',
      'diagram_get',
      'diagram_list',
      'diagram_rename',
      'diagram_render',
      'diagram_update',
    ];
    eq(JSON.stringify(tools), JSON.stringify(expected), '工具集为 8 个（按名操作）');

    const name = 'MCP 测试';
    let r = await mcp.call('diagram_create', { name, tags: ['t'], source: 'a -> b' });
    eq(r.diagram.name, name, 'create 按名字');

    r = await mcp.call('diagram_list', {});
    ok(r.diagrams.some((d) => d.name === name), 'list 含新文件');

    r = await mcp.call('diagram_get', { name });
    eq(r.diagram.source, 'a -> b', 'get 源码');

    r = await mcp.call('diagram_update', { name, description: '描述', tags: ['t', 'v2'] });
    eq(r.diagram.description, '描述', 'update 描述');
    ok(r.diagram.tags.includes('v2'), 'update 标签');

    r = await mcp.call('diagram_rename', { name, newName: 'MCP 改名' });
    eq(r.diagram.name, 'MCP 改名', 'rename 生效');
    const name2 = r.diagram.name;

    r = await mcp.call('diagram_render', { name: name2 });
    eq(r.ok, true, 'render(svg) ok');
    ok(r.svg?.includes('<svg'), 'render 返回 SVG');

    r = await mcp.call('diagram_render', { name: name2, format: 'png', scale: 2 });
    eq(r.format, 'png', 'render(png) 格式');
    ok(Buffer.from(r.pngBase64, 'base64').length > 100, 'render(png) 有图像数据');

    r = await mcp.call('diagram_render', { source: 'a -> {' });
    eq(r.ok, false, '编译错误 ok=false');
    ok(r.errors?.length > 0 && r.errors[0].range, '编译错误带 range');

    r = await mcp.call('diagram_export', { name: name2 });
    ok(r.url?.includes('/export.svg'), 'export 返回渲染链接');
    ok(r.editorUrl?.includes('/d/'), 'export 返回编辑深链接');

    r = await mcp.call('diagram_delete', { name: name2 });
    eq(r.deleted, true, 'delete 成功');

    // 删除后再 get 应该是 MCP 错误（不是崩溃）
    let threw = false;
    try {
      await mcp.call('diagram_get', { name: name2 });
    } catch {
      threw = true;
    }
    ok(threw, '删除后 get 抛错（而不是返回脏数据）');
  } finally {
    await mcp.close();
  }
}
