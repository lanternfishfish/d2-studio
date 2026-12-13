/**
 * 文件面板：图库以「文件系统」的方式呈现——**文件名就是标识**（和 REST / MCP 一致）。
 * 新建、打开、保存、重命名、删除、搜索、复制导出链接，操作语义都是文件。
 *
 * 「关联 + 自动同步」：打开或新建一个文件后，编辑器与它建立关联——
 *   · AI（MCP）改了它 → 编辑器轮询检测到，自动载入新版本并重新渲染
 *   · 你在编辑器里改 → 自动存回（防抖 1.2s），AI 随时拿到最新源码
 * 关联的文件名存在 localStorage（并同步到 URL #/名字，方便分享和刷新恢复）。
 *
 * 离线（后端未运行）时：面板显示提示，新建/保存降级为本地操作（保存 = 下载 .d2）。
 */

const $ = (id) => document.getElementById(id);

const LS_LINKED = 'd2studio.linkedName';
const LS_PANEL = 'd2studio.panelCollapsed';
const POLL_MS = 2500; // 检查 AI 更新的间隔
const PUSH_MS = 1200; // 本地编辑后自动保存的防抖
const WARN_AGAIN_MS = 15000; // 同一条「有新版本未载入」提示的最短间隔

const enc = (name) => encodeURIComponent(name);

export function initLibrary(api) {
  const state = {
    available: false,
    items: [],
    query: '',
  };

  // 当前打开的文件：{ name, committed（最后一次载入/推送的源码）, updatedAt, warnedAt }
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
    const foot = $('file-panel-foot');
    if (state.available) {
      foot.textContent = '';
      foot.classList.remove('offline');
      $('btn-file-new').disabled = false;
      refresh();
    } else {
      foot.textContent = '后端未运行：新建/保存不可用，Ctrl+S 会下载 .d2';
      foot.classList.add('offline');
      $('btn-file-new').disabled = true;
      unbind();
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
    // 只在有 body 时才带 Content-Type（DELETE 这类空 body 请求带上会触发 400）
    const headers = {};
    if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { headers, ...options });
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
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /* ── 应用内模态框（代替 prompt/confirm：iframe 沙箱里原生弹窗会被拦） ── */

  function modal({ title, message, input, okText = '确定', danger = false }) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      const box = document.createElement('div');
      box.className = 'modal';
      box.setAttribute('role', 'dialog');

      const t = document.createElement('div');
      t.className = 'modal-title';
      t.textContent = title;

      const body = document.createElement('div');
      body.className = 'modal-body';
      if (message) body.textContent = message;

      let inputEl = null;
      if (input) {
        inputEl = document.createElement('input');
        inputEl.className = 'input modal-input';
        inputEl.value = input.value ?? '';
        inputEl.placeholder = input.placeholder ?? '';
      }

      const actions = document.createElement('div');
      actions.className = 'modal-actions';
      const cancel = document.createElement('button');
      cancel.className = 'btn';
      cancel.textContent = '取消';
      const ok = document.createElement('button');
      ok.className = 'btn' + (danger ? ' danger' : ' primary');
      ok.textContent = okText;

      actions.append(cancel, ok);
      box.append(t);
      if (message) box.append(body);
      if (inputEl) box.append(inputEl);
      box.append(actions);
      backdrop.append(box);
      document.body.appendChild(backdrop);

      const done = (value) => {
        backdrop.remove();
        resolve(value);
      };
      cancel.addEventListener('click', () => done(null));
      ok.addEventListener('click', () => done(inputEl ? inputEl.value : true));
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) done(inputEl ? null : false);
      });
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
        inputEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') done(inputEl.value);
          if (e.key === 'Escape') done(null);
        });
      } else {
        ok.focus();
        ok.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') done(false);
        });
      }
    });
  }

  const modalInput = (title, value, placeholder) =>
    modal({ title, input: { value, placeholder }, okText: '确定' }).then((v) => (typeof v === 'string' ? v : null));
  const modalConfirm = (message, okText = '确定') =>
    modal({ title: '确认', message, okText, danger: true }).then((v) => v === true);

  /* ── URL 深链接（可分享 / 刷新恢复） ───────────────────── */
  // 支持两种入口：/d/{文件名}（路径，好看、可读）和 #/{文件名}（hash，免后端路由）

  function pathDeepLink() {
    const m = /^\/d\/([^/]+)\/?$/.exec(location.pathname);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }

  function hashName() {
    const m = /^#\/(.+)$/.exec(location.hash || '');
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return null;
    }
  }

  /** 统一规范成 #/名字 形式（打开文件后 URL 归一，两种入口都能用）。 */
  function setHash(name) {
    const next = name ? `#/${encodeURIComponent(name)}` : '';
    if (location.hash === next && location.pathname === '/') return;
    try {
      history.replaceState(null, '', `${location.origin}/${next}`);
    } catch { /* 忽略 */ }
  }

  /** 人可直接分享的编辑器深链接。 */
  function editorUrl(name) {
    return `${location.origin}/d/${encodeURIComponent(name)}`;
  }

  /* ── 关联 + 自动同步 ───────────────────────────────────── */

  /** 建立关联。source 传 null 表示「先不载入内容」（用于恢复上次关联/深链接）。 */
  function bindFile(name, source, updatedAt) {
    binding = {
      name,
      committed: source ?? null,
      updatedAt: updatedAt ?? null,
      warnedAt: 0,
    };
    try {
      localStorage.setItem(LS_LINKED, name);
    } catch { /* 忽略 */ }
    setHash(name);
    updateSyncChip();
    ensurePolling();
    if (source == null) loadCurrentIntoEditor();
    renderFiles();
  }

  function unbind() {
    binding = null;
    clearTimeout(pushTimer);
    try {
      localStorage.removeItem(LS_LINKED);
    } catch { /* 忽略 */ }
    setHash(null);
    updateSyncChip();
    api.onFileName('');
    renderFiles();
  }

  /** 把当前关联的文件载进编辑器（启动恢复时用）。 */
  async function loadCurrentIntoEditor() {
    if (!binding) return;
    try {
      const { diagram } = await request(`/api/diagrams/${enc(binding.name)}`);
      binding.committed = diagram.source;
      binding.updatedAt = diagram.updated_at;
      api.setSource(diagram.source, diagram.name);
      toast(`已打开「${diagram.name}」`, 'ok');
    } catch (err) {
      if (err.status === 404) {
        unbind();
        toast('上次打开的文件不存在了', 'error');
      }
    }
  }

  function updateSyncChip() {
    const chip = $('chip-linked');
    if (binding && state.available) {
      chip.textContent = '⇄ 自动同步';
      chip.removeAttribute('hidden');
      chip.title = 'AI（MCP）改这个文件时自动载入；你的改动也会自动存回。点这里取消关联';
    } else {
      chip.setAttribute('hidden', '');
    }
  }

  function ensurePolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollBinding, POLL_MS);
  }

  /** 轮询：AI（或别的进程）改了当前文件就同步进编辑器。 */
  async function pollBinding() {
    if (!binding || !state.available || binding.committed === null) return;
    try {
      const { diagram } = await request(`/api/diagrams/${enc(binding.name)}`);
      if (diagram.source !== binding.committed) {
        const doc = api.getSource();
        if (doc === binding.committed) {
          binding.committed = diagram.source;
          binding.updatedAt = diagram.updated_at;
          api.setSource(diagram.source, diagram.name);
          toast(`「${diagram.name}」有新版本（AI 更新），已自动载入`, 'ok');
          refresh();
        } else {
          const now = Date.now();
          if (now - binding.warnedAt > WARN_AGAIN_MS) {
            binding.warnedAt = now;
            toast(`「${diagram.name}」有新版本（AI 更新），当前有本地改动未载入`, '');
          }
        }
      }
    } catch (err) {
      if (err.status === 404) {
        unbind();
        toast('当前文件已被删除或改名，已取消关联', 'error');
        refresh();
      }
    }
  }

  /** 编辑器内容变化（main.js 的 onChange 里调用）→ 防抖自动保存。 */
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
      const { diagram } = await request(`/api/diagrams/${enc(binding.name)}`, {
        method: 'PUT',
        body: JSON.stringify({ source: doc }),
      });
      binding.committed = diagram.source;
      binding.updatedAt = diagram.updated_at;
      api.markDirty(false);
    } catch { /* 后端暂时不可用就下次再试 */ }
  }

  /** 切换文件前，先把当前文件的未推送改动刷过去，避免丢内容。 */
  async function flushPending() {
    clearTimeout(pushTimer);
    if (binding && binding.committed !== null && api.getSource() !== binding.committed) {
      await pushCurrent();
    }
  }

  /* ── 面板开关 ──────────────────────────────────────────── */
  function applyPanel(collapsed) {
    $('file-panel').classList.toggle('collapsed', collapsed);
    try {
      localStorage.setItem(LS_PANEL, collapsed ? '1' : '0');
    } catch { /* 忽略 */ }
  }

  function focusPanel() {
    applyPanel(false);
    $('file-search').focus();
    refresh();
  }

  /* ── 文件列表 ──────────────────────────────────────────── */
  async function refresh() {
    if (!state.available) return;
    try {
      const { diagrams } = await request('/api/diagrams');
      state.items = diagrams;
      renderFiles();
    } catch (err) {
      $('file-panel-foot').textContent = '读取失败：' + err.message;
    }
  }

  function renderFiles() {
    const list = $('file-list');
    if (!list) return;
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
      li.textContent = q ? '没有匹配的文件' : state.available ? '还没有文件——点「＋ 新建」' : '后端未运行';
      list.appendChild(li);
      return;
    }
    for (const d of items) {
      list.appendChild(renderRow(d));
    }
  }

  function renderRow(d) {
    const li = document.createElement('li');
    li.className = 'file-row';
    if (binding && d.name === binding.name) li.classList.add('current');
    li.title = `打开「${d.name}」（${timeText(d.updated_at)}）`;
    li.addEventListener('click', () => openItem(d));

    const icon = document.createElement('span');
    icon.className = 'file-icon';
    icon.textContent = '◇';

    const main = document.createElement('div');
    main.className = 'file-main';

    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = d.name;

    const meta = document.createElement('span');
    meta.className = 'file-meta';
    const parts = [timeText(d.updated_at)];
    if (d.tags?.length) parts.push(d.tags.map((t) => '#' + t).join(' '));
    meta.textContent = parts.filter(Boolean).join(' · ');

    main.append(name, meta);

    const actions = document.createElement('div');
    actions.className = 'file-actions';
    actions.append(
      actionBtn('✎', '重命名', (e) => {
        e.stopPropagation();
        renameItem(d);
      }),
      actionBtn('⧉', '复制编辑链接（打开即载入这张图）', (e) => {
        e.stopPropagation();
        copyEditorLink(d);
      }),
      actionBtn('↗', '复制导出链接', (e) => {
        e.stopPropagation();
        copyExport(d);
      }),
      actionBtn('✕', '删除', (e) => {
        e.stopPropagation();
        removeItem(d);
      }),
    );

    li.append(icon, main, actions);
    return li;
  }

  function actionBtn(text, title, onClick) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn file-action';
    btn.textContent = text;
    btn.title = title;
    btn.addEventListener('click', onClick);
    return btn;
  }

  /* ── 文件操作 ──────────────────────────────────────────── */

  /** 新建文件（像新建文件：输入文件名 → 建一张空图并打开）。 */
  async function newFile() {
    if (!state.available) {
      toast('后端未运行：新建会直接用本地编辑器', '');
      return false;
    }
    await flushPending();
    const name = await modalInput('新建文件', '未命名图');
    if (name === null) return false;
    const trimmed = name.trim();
    if (!trimmed) {
      toast('文件名不能为空', 'error');
      return false;
    }
    const existing = state.items.find((d) => d.name === trimmed);
    if (existing) {
      if (!(await modalConfirm(`已存在同名文件「${trimmed}」，要打开它吗？`))) return false;
      await openItem(existing);
      return true;
    }
    try {
      const { diagram } = await request(`/api/diagrams/${enc(trimmed)}`, {
        method: 'POST',
        body: JSON.stringify({ source: '' }),
      });
      api.setSource('', diagram.name);
      bindFile(diagram.name, diagram.source, diagram.updated_at);
      api.markDirty(false);
      refresh();
      toast(`已新建文件「${diagram.name}」`, 'ok');
      return true;
    } catch (err) {
      toast('新建失败：' + err.message, 'error');
      return false;
    }
  }

  /** 保存当前内容到当前文件（没打开文件就先新建）。离线时下载 .d2。 */
  async function saveCurrent() {
    if (!state.available) {
      api.downloadD2();
      toast('后端未运行，已下载 .d2 文件', '');
      return;
    }
    if (!binding) {
      const ok = await newFileFromCurrent();
      if (ok) toast('已保存为新文件', 'ok');
      return;
    }
    const source = api.getSource();
    try {
      const { diagram } = await request(`/api/diagrams/${enc(binding.name)}`, {
        method: 'PUT',
        body: JSON.stringify({ source }),
      });
      binding.committed = diagram.source;
      binding.updatedAt = diagram.updated_at;
      api.markDirty(false);
      refresh();
      toast(`已保存「${diagram.name}」`, 'ok');
    } catch (err) {
      if (err.status === 404) {
        // 文件被删了：用当前内容重新建一个同名文件
        if (await modalConfirm(`文件「${binding.name}」已不存在，要用当前内容重建吗？`)) {
          try {
            const { diagram } = await request(`/api/diagrams/${enc(binding.name)}`, {
              method: 'POST',
              body: JSON.stringify({ source }),
            });
            bindFile(diagram.name, diagram.source, diagram.updated_at);
            api.markDirty(false);
            refresh();
            toast(`已重建文件「${diagram.name}」`, 'ok');
          } catch (e) {
            toast('重建失败：' + e.message, 'error');
          }
        } else {
          unbind();
        }
        return;
      }
      toast('保存失败：' + err.message, 'error');
    }
  }

  /** 用当前编辑器内容新建一个文件并打开。 */
  async function newFileFromCurrent() {
    const source = api.getSource();
    const suggested = (source.split('\n')[0] || '').replace(/[:\s]/g, '').slice(0, 20) || '未命名图';
    const name = await modalInput('保存为新文件', suggested);
    if (name === null) return false;
    const trimmed = name.trim();
    if (!trimmed) {
      toast('文件名不能为空', 'error');
      return false;
    }
    try {
      const { diagram } = await request(`/api/diagrams/${enc(trimmed)}`, {
        method: 'POST',
        body: JSON.stringify({ source }),
      });
      api.setSource(source, diagram.name);
      bindFile(diagram.name, diagram.source, diagram.updated_at);
      api.markDirty(false);
      refresh();
      toast(`已保存为新文件「${diagram.name}」`, 'ok');
      return true;
    } catch (err) {
      toast('保存失败：' + err.message, 'error');
      return false;
    }
  }

  async function openItem(d) {
    if (!state.available) return;
    if (binding && binding.name === d.name && api.getSource() === binding.committed) {
      return; // 已经是当前文件且内容一致
    }
    await flushPending();
    try {
      const { diagram } = await request(`/api/diagrams/${enc(d.name)}`);
      api.setSource(diagram.source, diagram.name);
      bindFile(diagram.name, diagram.source, diagram.updated_at);
      toast(`已打开「${diagram.name}」`, 'ok');
    } catch (err) {
      toast('打开失败：' + err.message, 'error');
    }
  }

  async function renameItem(d) {
    const name = await modalInput('重命名', d.name);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === d.name) return;
    try {
      const { diagram } = await request(`/api/diagrams/${enc(d.name)}`, {
        method: 'PUT',
        body: JSON.stringify({ name: trimmed }),
      });
      if (binding && binding.name === d.name) {
        binding.name = diagram.name;
        try {
          localStorage.setItem(LS_LINKED, diagram.name);
        } catch { /* 忽略 */ }
        setHash(diagram.name);
        api.onFileName(diagram.name);
      }
      refresh();
      toast(`已重命名为「${diagram.name}」`, 'ok');
    } catch (err) {
      toast('重命名失败：' + err.message, 'error');
    }
  }

  async function removeItem(d) {
    if (!(await modalConfirm(`确定删除文件「${d.name}」？删除后不可恢复。`))) return;
    try {
      await request(`/api/diagrams/${enc(d.name)}`, { method: 'DELETE' });
      if (binding && binding.name === d.name) unbind();
      toast(`已删除「${d.name}」`);
      refresh();
    } catch (err) {
      toast('删除失败：' + err.message, 'error');
    }
  }

  async function copyExport(d) {
    const url = `${location.origin}/api/diagrams/${enc(d.name)}/export.svg`;
    try {
      await navigator.clipboard.writeText(url);
      toast(`导出链接已复制：${url}`, 'ok');
    } catch {
      toast('浏览器拒绝了剪贴板访问', 'error');
    }
  }

  async function copyEditorLink(d) {
    const url = editorUrl(d.name);
    try {
      await navigator.clipboard.writeText(url);
      toast(`编辑链接已复制：${url}`, 'ok');
    } catch {
      toast('浏览器拒绝了剪贴板访问', 'error');
    }
  }

  /* ── 事件 ──────────────────────────────────────────────── */
  $('btn-file-new').addEventListener('click', () => newFile());
  $('btn-panel-collapse').addEventListener('click', () => applyPanel(true));
  $('file-search').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderFiles();
  });
  $('chip-linked').addEventListener('click', () => {
    if (!binding) return;
    const n = binding.name;
    unbind();
    toast(`已取消关联（文件「${n}」内容不变）`);
  });

  // 恢复面板折叠状态
  try {
    if (localStorage.getItem(LS_PANEL) === '1') applyPanel(true);
  } catch { /* 忽略 */ }

  probe().then((ok) => {
    if (!ok) return;
    const stored = (() => {
      try {
        return localStorage.getItem(LS_LINKED) || '';
      } catch {
        return '';
      }
    })();
    // 深链接优先：/d/{名字} > #/{名字} > 上次打开的文件
    const target = pathDeepLink() || hashName() || stored;
    if (target) bindFile(target, null, 0);
  });

  return {
    isOnline: () => state.available,
    newFile,
    saveCurrent,
    focusPanel,
    flushPending,
    unbind,
    onLocalEdit,
  };
}
