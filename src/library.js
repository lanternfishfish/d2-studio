/**
 * 图库：把图存到后端（SQLite），列出、打开、删除，复制导出链接。
 *
 * 后端不在线时（纯离线模式），图库按钮置灰并提示。
 * API 约定见 backend/src/api.ts（REST /api/diagrams...）。
 *
 * 「关联 + 自动同步」：打开或保存一张图后，编辑器与它建立关联——
 *   · AI（MCP）改了这张图 → 编辑器轮询检测到，自动载入新版本并重新渲染
 *   · 你在编辑器里改 → 自动存回图库（防抖 1.2s），AI 随时拿到最新源码
 * 关联 id 存 localStorage，刷新页面后自动恢复。
 */

const $ = (id) => document.getElementById(id);

const LS_LINKED = 'd2studio.linkedId';
const POLL_MS = 2500; // 检查 AI 更新的间隔
const PUSH_MS = 1200; // 本地编辑后自动存回图库的防抖
const WARN_AGAIN_MS = 15000; // 同一条「有新版本未载入」提示的最短间隔

export function initLibrary(api) {
  const state = {
    available: false,
    items: [],
    query: '',
  };

  // 当前关联的图：{ id, committed（最后一次载入/推送给服务器的源码）, updatedAt, warnedAt }
  let binding = null;
  let pollTimer = null;
  let pushTimer = null;

  /* ── 后端探测 ──────────────────────────────────────────── */
  async function probe() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      state.available = res.ok;
    } catch {
      state.available = false;
    }
    const btn = $('btn-library');
    if (state.available) {
      btn.disabled = false;
      btn.title = '图库（存到后端 SQLite）';
    } else {
      btn.disabled = true;
      btn.title = '图库不可用：后端未运行（命令行跑 `d2studio` 或 `npm run dev:backend`）';
    }
    if (!state.available) unbind();
    else updateLinkedChip();
    return state.available;
  }

  /* ── 小工具 ────────────────────────────────────────────── */
  function toast(message, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = message;
    $('toasts').appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .25s, transform .25s';
      el.style.opacity = '0';
      el.style.transform = 'translateY(4px)';
      setTimeout(() => el.remove(), 260);
    }, 2400);
  }

  async function request(path, options) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = body?.error || JSON.stringify(body?.errors || body).slice(0, 200);
      } catch { /* 忽略 */ }
      const err = new Error(detail || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }

  function timeText(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /* ── 关联 + 自动同步 ───────────────────────────────────── */

  /** 建立关联。source/updatedAt 传 null 表示「先不载入内容」（用于恢复上次关联）。 */
  function bindDiagram(id, source, updatedAt) {
    binding = { id, committed: source ?? null, updatedAt: updatedAt ?? null, warnedAt: 0 };
    try {
      localStorage.setItem(LS_LINKED, String(id));
    } catch { /* 忽略 */ }
    updateLinkedChip();
    ensurePolling();
    if (source == null) loadLinkedIntoEditor();
  }

  function unbind() {
    binding = null;
    clearTimeout(pushTimer);
    try {
      localStorage.removeItem(LS_LINKED);
    } catch { /* 忽略 */ }
    updateLinkedChip();
  }

  /** 恢复上次关联时，直接把那张图的源码载进编辑器。 */
  async function loadLinkedIntoEditor() {
    if (!binding) return;
    try {
      const { diagram } = await request(`/api/diagrams/${binding.id}`);
      binding.committed = diagram.source;
      binding.updatedAt = diagram.updated_at;
      api.setSource(diagram.source, diagram.name || `diagram-${diagram.id}`);
      toast(`已自动打开上次关联的图 #${binding.id}`, 'ok');
    } catch (err) {
      if (err.status === 404) {
        unbind();
        toast('上次关联的图已被删除', 'error');
      }
    }
  }

  function updateLinkedChip() {
    const chip = $('chip-linked');
    if (binding && state.available) {
      chip.textContent = `已关联 #${binding.id} · 自动同步`;
      chip.removeAttribute('hidden');
      chip.title = 'AI（MCP）更新此图时自动载入；你在编辑器里的改动也会自动存回图库。点这里取消关联';
    } else {
      chip.setAttribute('hidden', '');
    }
  }

  function ensurePolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollBinding, POLL_MS);
  }

  /** 轮询：AI（或别的进程）改了关联图就同步进编辑器。 */
  async function pollBinding() {
    if (!binding || !state.available || binding.committed === null) return;
    try {
      const { diagram } = await request(`/api/diagrams/${binding.id}`);
      if (diagram.source !== binding.committed) {
        const doc = api.getSource();
        if (doc === binding.committed) {
          // 编辑器里没有未推送的改动 → 直接载入新版本
          binding.committed = diagram.source;
          binding.updatedAt = diagram.updated_at;
          api.setSource(diagram.source, diagram.name || `diagram-${diagram.id}`);
          toast(`图 #${binding.id} 有新版本（AI 更新），已自动载入`, 'ok');
        } else {
          // 用户正在改，不覆盖；提醒一次（限制频率）
          const now = Date.now();
          if (now - binding.warnedAt > WARN_AGAIN_MS) {
            binding.warnedAt = now;
            toast(`图 #${binding.id} 有新版本（AI 更新），当前有本地改动未载入`, '');
          }
        }
      }
    } catch (err) {
      if (err.status === 404) {
        unbind();
        toast('关联的图已被删除，已取消自动同步', 'error');
      }
    }
  }

  /** 编辑器内容变化（main.js 的 onChange 里调用）→ 防抖自动存回图库。 */
  function onLocalEdit() {
    if (!binding || !state.available || binding.committed === null) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushCurrent, PUSH_MS);
  }

  async function pushCurrent() {
    if (!binding || !state.available || binding.committed === null) return;
    const doc = api.getSource();
    if (doc === binding.committed) return;
    try {
      const { diagram } = await request(`/api/diagrams/${binding.id}`, {
        method: 'PUT',
        body: JSON.stringify({ source: doc }),
      });
      binding.committed = diagram.source;
      binding.updatedAt = diagram.updated_at;
    } catch { /* 后端暂时不可用就不自动存，下次再试 */ }
  }

  /* ── 抽屉开关 ──────────────────────────────────────────── */
  function open() {
    if (!state.available) return;
    $('library').removeAttribute('hidden');
    $('library-backdrop').removeAttribute('hidden');
    $('library-search').value = state.query;
    refresh();
    $('library-search').focus();
  }

  function close() {
    $('library').setAttribute('hidden', '');
    $('library-backdrop').setAttribute('hidden', '');
  }

  /* ── 列表 ──────────────────────────────────────────────── */
  async function refresh() {
    const list = $('library-list');
    const hint = $('library-hint');
    list.classList.add('loading');
    try {
      const { diagrams } = await request('/api/diagrams?include=source');
      state.items = diagrams;
      render();
      hint.textContent = state.items.length ? '' : '图库还是空的——点「保存当前」把这张图存进去';
    } catch (err) {
      hint.textContent = '读取图库失败：' + err.message;
    } finally {
      list.classList.remove('loading');
    }
  }

  function render() {
    const list = $('library-list');
    const q = state.query.trim().toLowerCase();
    const items = state.items.filter((d) => {
      if (!q) return true;
      return (
        d.name.toLowerCase().includes(q) ||
        (d.description || '').toLowerCase().includes(q) ||
        (d.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });
    list.replaceChildren();
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'library-empty';
      li.textContent = q ? '没有匹配的图' : '图库是空的';
      list.appendChild(li);
      return;
    }
    for (const d of items) {
      list.appendChild(renderItem(d));
    }
  }

  function renderItem(d) {
    const li = document.createElement('li');
    li.className = 'library-item';
    if (binding && d.id === binding.id) li.classList.add('linked');

    const main = document.createElement('div');
    main.className = 'library-item-main';

    const title = document.createElement('div');
    title.className = 'library-item-title';
    title.textContent = d.name || `#${d.id}`;
    if (binding && d.id === binding.id) title.textContent += ' · 已关联';

    const meta = document.createElement('div');
    meta.className = 'library-item-meta';
    const parts = [`#${d.id}`, timeText(d.updated_at)];
    if (d.tags?.length) parts.push(d.tags.map((t) => '#' + t).join(' '));
    meta.textContent = parts.join(' · ');

    main.append(title, meta);
    li.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'library-item-actions';
    actions.append(
      actionBtn('打开', 'primary', () => openItem(d)),
      actionBtn('导出链接', '', () => copyExport(d)),
      actionBtn('删除', 'danger', () => removeItem(d)),
    );
    li.appendChild(actions);
    return li;
  }

  function actionBtn(label, kind, onClick) {
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm' + (kind ? ' ' + kind : '');
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  /* ── 操作 ──────────────────────────────────────────────── */
  async function saveCurrent() {
    const source = api.getSource();
    if (!source.trim()) {
      toast('编辑器里还没有内容，先写点 D2 代码', 'error');
      return;
    }
    const suggested = (source.split('\n')[0] || '').replace(/[:\s]/g, '').slice(0, 20) || '未命名图';
    const name = prompt('给这张图起个名字：', suggested);
    if (name === null) return;
    const tagsText = prompt('标签（逗号分隔，可留空）：', '');
    if (tagsText === null) return;
    const tags = tagsText.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    try {
      if (binding) {
        // 已关联 → 更新到同一张图
        const { diagram } = await request(`/api/diagrams/${binding.id}`, {
          method: 'PUT',
          body: JSON.stringify({ name: name.trim(), tags, source }),
        });
        binding.committed = diagram.source;
        binding.updatedAt = diagram.updated_at;
        toast(`已更新图 #${diagram.id} ${diagram.name}`, 'ok');
      } else {
        const { diagram } = await request('/api/diagrams', {
          method: 'POST',
          body: JSON.stringify({ name: name.trim() || undefined, tags, source }),
        });
        bindDiagram(diagram.id, diagram.source, diagram.updated_at);
        toast(`已存入图库 #${diagram.id} ${diagram.name}，并已关联（AI 可改这张图）`, 'ok');
      }
      refresh();
    } catch (err) {
      toast('保存失败：' + err.message, 'error');
    }
  }

  async function openItem(d) {
    try {
      const { diagram } = await request(`/api/diagrams/${d.id}`);
      api.setSource(diagram.source, diagram.name || `diagram-${diagram.id}`);
      bindDiagram(diagram.id, diagram.source, diagram.updated_at);
      close();
      toast(`已打开 #${diagram.id} ${diagram.name}，已关联（AI 可改这张图）`, 'ok');
    } catch (err) {
      toast('打开失败：' + err.message, 'error');
    }
  }

  async function removeItem(d) {
    if (!confirm(`确定删除「${d.name}」？删除后不可恢复。`)) return;
    try {
      await request(`/api/diagrams/${d.id}`, { method: 'DELETE' });
      if (binding && binding.id === d.id) unbind();
      toast(`已删除 #${d.id} ${d.name}`);
      refresh();
    } catch (err) {
      toast('删除失败：' + err.message, 'error');
    }
  }

  async function copyExport(d) {
    const url = `${location.origin}/api/diagrams/${d.id}/export.svg`;
    try {
      await navigator.clipboard.writeText(url);
      toast(`导出链接已复制：${url}`, 'ok');
    } catch {
      toast('浏览器拒绝了剪贴板访问', 'error');
    }
  }

  /* ── 事件 ──────────────────────────────────────────────── */
  $('btn-library').addEventListener('click', open);
  $('btn-library-close').addEventListener('click', close);
  $('library-backdrop').addEventListener('click', close);
  $('btn-library-save').addEventListener('click', saveCurrent);
  $('chip-linked').addEventListener('click', () => {
    if (!binding) return;
    unbind();
    toast('已取消自动同步');
  });
  $('library-search').addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('library').hidden) close();
  });

  probe().then((ok) => {
    if (ok) {
      toast('已连接后端，图库可用', 'ok');
      const linked = (() => {
        try {
          return Number(localStorage.getItem(LS_LINKED) || '');
        } catch {
          return 0;
        }
      })();
      if (Number.isInteger(linked) && linked > 0) bindDiagram(linked, null, null);
    }
  });

  return { bindDiagram, unbind, onLocalEdit };
}
