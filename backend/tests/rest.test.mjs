// REST API 测试：文件名即标识、CRUD、渲染、导出、深链接、容错。
import { assert, eq, ok, tmpDb, startServer } from './harness.mjs';

const enc = encodeURIComponent;

async function req(base, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(headers).length ? headers : body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch { /* 非 JSON（如图片） */ }
  return { status: res.status, data, res };
}

export async function restTests() {
  console.log('\n【REST API】');
  const db = tmpDb('d2studio-rest-');
  const { base, stop } = await startServer({ db });
  try {
    // —— 健康检查 / 静态前端 ——
    let r = await req(base, 'GET', '/api/health');
    eq(r.status, 200, 'health 200');
    ok(r.data?.ok === true, 'health ok=true');

    r = await fetch(base + '/').then((x) => x);
    eq(r.status, 200, '静态前端 / 可访问');
    ok((await r.text()).includes('file-panel'), '前端含文件面板');

    // —— 新建（中文文件名） ——
    const name = '订单系统';
    r = await req(base, 'POST', `/api/diagrams/${enc(name)}`, { source: 'a -> b', tags: ['架构'] });
    eq(r.status, 201, '新建 201');
    eq(r.data.diagram.name, name, '新建返回文件名');
    ok(!('id' in r.data.diagram), '响应不暴露数字 id（name-as-id）');

    // —— 重名 409 ——
    r = await req(base, 'POST', `/api/diagrams/${enc(name)}`, { source: 'x' });
    eq(r.status, 409, '重名 409');

    // —— 读取 ——
    r = await req(base, 'GET', `/api/diagrams/${enc(name)}`);
    eq(r.status, 200, '读取 200');
    eq(r.data.diagram.source, 'a -> b', '读取源码一致');

    // —— 列表 / 搜索 / 标签 ——
    r = await req(base, 'GET', '/api/diagrams');
    ok(r.data.diagrams.some((d) => d.name === name), '列表包含新文件');
    ok(!('source' in r.data.diagrams[0]), '列表默认不含源码');
    r = await req(base, 'GET', '/api/diagrams?include=source');
    ok('source' in r.data.diagrams.find((d) => d.name === name), 'include=source 带源码');
    r = await req(base, 'GET', `/api/diagrams?q=${enc('订单')}`);
    ok(r.data.diagrams.length === 1, '?q= 模糊搜索');
    r = await req(base, 'GET', `/api/diagrams?tag=${enc('架构')}`);
    ok(r.data.diagrams.some((d) => d.name === name), '?tag= 标签过滤');

    // —— 更新 ——
    r = await req(base, 'PUT', `/api/diagrams/${enc(name)}`, { source: 'x -> y', description: '新描述' });
    eq(r.status, 200, '更新 200');
    eq(r.data.diagram.source, 'x -> y', '更新源码生效');
    eq(r.data.diagram.description, '新描述', '更新描述生效');

    // —— 改名 ——
    const name2 = '订单系统-v2';
    r = await req(base, 'PUT', `/api/diagrams/${enc(name)}`, { name: name2 });
    eq(r.status, 200, '改名 200');
    eq(r.data.diagram.name, name2, '改名后名字正确');
    r = await req(base, 'GET', `/api/diagrams/${enc(name)}`);
    eq(r.status, 404, '旧名 404');
    r = await req(base, 'PUT', `/api/diagrams/${enc(name2)}`, { name: 'a/b' });
    eq(r.status, 404, '改名到非法名 → 404（目标无效）');

    // —— 非法名 ——
    for (const bad of ['..', 'a%2Fb', '.']) {
      r = await req(base, 'POST', `/api/diagrams/${bad}`, { source: 'x' });
      ok(r.status === 400 || r.status === 404, `非法名「${bad}」被拒（${r.status}）`);
    }

    // —— 渲染 ——
    r = await req(base, 'POST', '/api/render', { source: 'a -> b' });
    eq(r.status, 200, '渲染 SVG 200');
    ok(r.data.svg?.startsWith('<?xml') || r.data.svg?.includes('<svg'), '返回 SVG 文本');

    r = await req(base, 'POST', '/api/render', { name: name2, format: 'png' });
    eq(r.status, 200, '按名渲染 PNG 200');
    eq(r.data.format, 'png', 'PNG 格式标记');
    const png = Buffer.from(r.data.pngBase64, 'base64');
    ok(png.length > 100 && png[0] === 0x89 && png[1] === 0x50, 'PNG 魔数正确');

    r = await req(base, 'POST', '/api/render', { source: 'a -> {' });
    eq(r.status, 422, '编译失败 422');
    ok(Array.isArray(r.data.errors) && r.data.errors[0]?.range, '错误带 range');

    r = await req(base, 'POST', '/api/render', {});
    eq(r.status, 400, '缺 source/name → 400');

    // —— 导出 ——
    r = await fetch(`${base}/api/diagrams/${enc(name2)}/export.svg`);
    eq(r.status, 200, 'export.svg 200');
    eq(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8', 'export.svg Content-Type');
    ok((await r.text()).includes('<svg'), 'export.svg 内容是 SVG');

    r = await fetch(`${base}/api/diagrams/${enc(name2)}/export.png?scale=2`);
    eq(r.status, 200, 'export.png 200');
    eq(r.headers.get('content-type'), 'image/png', 'export.png Content-Type');

    // —— 深链接 ——
    r = await fetch(`${base}/d/${enc(name2)}`);
    eq(r.status, 200, '深链接 /d/{名字} 200');
    ok((await r.text()).includes('file-panel'), '深链接返回编辑器页面');

    // —— 删除（含回归：空 body + Content-Type: application/json） ——
    r = await fetch(`${base}/api/diagrams/${enc(name2)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });
    eq(r.status, 204, 'DELETE 带 Content-Type 空 body → 204（回归）');

    r = await req(base, 'DELETE', `/api/diagrams/${enc(name2)}`);
    eq(r.status, 404, '重复删除 404');
    r = await req(base, 'GET', `/api/diagrams/${enc(name2)}`);
    eq(r.status, 404, '删除后读取 404');
  } finally {
    stop();
  }
}
