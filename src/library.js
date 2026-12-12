/**
 * 图库：把图存到后端（SQLite），列出、打开、删除，复制导出链接。
 *
 * 后端不在线时（纯离线模式），图库按钮置灰并提示。
 * API 约定见 backend/src/api.ts（REST /api/diagrams...）。
 */

const $ = (id) => document.getElementById(id);

export function initLibrary(api) {
  const state = {
    available: false,
    items: [],
    query: '',
  };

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
      throw new Error(detail || `HTTP ${res.status}`);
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

    const main = document.createElement('div');
    main.className = 'library-item-main';

    const title = document.createElement('div');
    title.className = 'library-item-title';
    title.textContent = d.name || `#${d.id}`;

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
      const { diagram } = await request('/api/diagrams', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim() || undefined, tags, source }),
      });
      toast(`已存入图库：#${diagram.id} ${diagram.name}`, 'ok');
      refresh();
    } catch (err) {
      toast('保存失败：' + err.message, 'error');
    }
  }

  async function openItem(d) {
    try {
      const { diagram } = await request(`/api/diagrams/${d.id}`);
      api.setSource(diagram.source, diagram.name || `diagram-${diagram.id}`);
      close();
      toast(`已打开 #${diagram.id} ${diagram.name}`, 'ok');
    } catch (err) {
      toast('打开失败：' + err.message, 'error');
    }
  }

  async function removeItem(d) {
    if (!confirm(`确定删除「${d.name}」？删除后不可恢复。`)) return;
    try {
      await request(`/api/diagrams/${d.id}`, { method: 'DELETE' });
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
  $('library-search').addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('library').hidden) close();
  });

  probe().then((ok) => {
    if (ok) toast('已连接后端，图库可用', 'ok');
  });
}
