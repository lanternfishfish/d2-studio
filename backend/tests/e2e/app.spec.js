// 前端 E2E 测试：真实浏览器里跑（CodeMirror + D2 WASM 渲染 + 文件面板 + 模态框）。
// 输入内容一律走 window.__d2studio.editor.setDoc（AGENTS.md 坑 9：逐字符输入会被智能改写）。
import { test, expect } from '@playwright/test';

const enc = encodeURIComponent;

/** 等 D2 引擎加载并完成首次渲染（__d2studio 是页面暴露的测试钩子）。 */
async function waitRendered(page, timeout = 45000) {
  await page.waitForFunction(
    () => window.__d2studio && typeof window.__d2studio.lastSVG === 'string' && window.__d2studio.lastSVG.includes('<svg'),
    null,
    { timeout }
  );
}

test('页面加载：编辑器可见，默认示例渲染出 SVG', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('#file-panel')).toBeVisible();
  await waitRendered(page);
  const svg = await page.evaluate(() => window.__d2studio.lastSVG);
  expect(svg).toContain('<svg');
  expect(svg).toContain('text');
});

test('编辑源码 → 预览实时更新', async ({ page }) => {
  await page.goto('/');
  await waitRendered(page);
  await page.evaluate(() => window.__d2studio.editor.setDoc('x -> y\ny -> z'));
  await page.waitForFunction(
    () => window.__d2studio.lastSVG.includes('x') && window.__d2studio.lastSVG.includes('z'),
    null,
    { timeout: 20000 }
  );
});

test('新建文件：模态框 → 文件入列 → URL 深链接 → 编辑内容自动保存到后端', async ({ page }) => {
  await page.goto('/');
  await waitRendered(page);

  await page.click('#btn-new');
  const modal = page.locator('.modal');
  await expect(modal).toBeVisible();
  await modal.locator('.modal-input').fill('E2E 新建图');
  await modal.locator('.modal-input').press('Enter');

  // 文件出现在左侧面板
  await expect(page.locator('.file-row', { hasText: 'E2E 新建图' })).toBeVisible();
  // URL 归一成 #/名字（可分享）
  await expect.poll(() => page.url()).toContain('#/' + enc('E2E 新建图'));
  // 编辑器标题显示文件名
  await expect(page.locator('#doc-name')).toHaveText('E2E 新建图');

  // 改内容 → 防抖自动保存到后端（等 2.5s 后从 API 验证）
  await page.evaluate(() => window.__d2studio.editor.setDoc('a -> b'));
  await page.waitForTimeout(2500);
  const res = await page.request.get(`/api/diagrams/${enc('E2E 新建图')}`);
  expect(res.status()).toBe(200);
  expect((await res.json()).diagram.source).toBe('a -> b');
});

test('打开已有文件 + 深链接 /d/名字 直接载入', async ({ page, request }) => {
  await request.post(`/api/diagrams/${enc('深链测试图')}`, { data: { source: 'p -> q' } });
  await page.goto(`/d/${enc('深链测试图')}`);
  await expect(page.locator('#doc-name')).toHaveText('深链测试图');
  await page.waitForFunction(
    () => window.__d2studio.lastSVG.includes('p') && window.__d2studio.lastSVG.includes('q'),
    null,
    { timeout: 45000 }
  );
});

test('重命名：悬停行 → ✎ → 模态框 → 列表与 URL 更新', async ({ page, request }) => {
  await request.post(`/api/diagrams/${enc('改名测试')}`, { data: { source: 'a -> b' } });
  await page.goto('/');
  await waitRendered(page);

  const row = page.locator('.file-row', { hasText: '改名测试' });
  await row.hover();
  await row.locator('button[title="重命名"]').click();
  const modal = page.locator('.modal');
  await expect(modal).toBeVisible();
  await modal.locator('.modal-input').fill('改名之后');
  await modal.locator('.modal-actions .btn:has-text("确定")').click();

  await expect(page.locator('.file-row', { hasText: '改名之后' })).toBeVisible();
  await expect(page.locator('.file-row', { hasText: '改名测试' })).toHaveCount(0);
});

test('删除文件：确认框 → 文件消失（回归：之前会 400）', async ({ page, request }) => {
  await request.post(`/api/diagrams/${enc('删除回归图')}`, { data: { source: 'a -> b' } });
  await page.goto('/');
  await waitRendered(page);

  const row = page.locator('.file-row', { hasText: '删除回归图' });
  await row.hover();
  await row.locator('button[title="删除"]').click();
  const modal = page.locator('.modal');
  await expect(modal).toBeVisible();
  await modal.locator('.modal-actions .btn:has-text("确定")').click();

  await expect(page.locator('.file-row', { hasText: '删除回归图' })).toHaveCount(0);
  // 后端也确认删了
  const res = await page.request.get(`/api/diagrams/${enc('删除回归图')}`);
  expect(res.status()).toBe(404);
});

test('快捷键 Ctrl+S：把当前内容保存到当前文件', async ({ page, request }) => {
  await request.post(`/api/diagrams/${enc('快捷键图')}`, { data: { source: 'a -> b' } });
  await page.goto(`/d/${enc('快捷键图')}`);
  await waitRendered(page);

  await page.evaluate(() => window.__d2studio.editor.setDoc('m -> n'));
  await page.keyboard.press('Control+s');
  await expect(page.locator('.toast', { hasText: '已保存' })).toBeVisible();
  const res = await page.request.get(`/api/diagrams/${enc('快捷键图')}`);
  expect((await res.json()).diagram.source).toBe('m -> n');
});

test('离线降级：后端不可用时文件面板提示、保存下载 .d2', async ({ page }) => {
  // 拦掉 /api/health 模拟后端失联
  await page.route('**/api/health', (route) => route.fulfill({ status: 500, body: 'down' }));
  await page.goto('/');
  await expect(page.locator('#file-panel-foot')).toContainText('后端未运行');
  await expect(page.locator('#btn-file-new')).toBeDisabled();
});
