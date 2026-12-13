/**
 * D2 Studio —— 所见即所得的 D2 架构图编辑器。
 *
 * 左侧写 D2 源码，右侧实时渲染；两边双向联动：
 *   · 光标停在某个节点上 → 预览里高亮对应图元
 *   · 点预览里的图元   → 编辑器跳到它的定义行
 */
import './styles.css';
import { D2 } from '@terrastruct/d2';
import { createEditor } from './editor.js';
import { Viewer } from './viewer.js';
import { buildSourceIndex } from './source-index.js';
import { THEMES, AUTO_THEME, themeIsDark } from './themes.js';
import { EXAMPLES, DEFAULT_SOURCE } from './examples.js';
import { initLibrary } from './library.js';

/* ── 小工具 ─────────────────────────────────────────────── */

const $ = (id) => document.getElementById(id);
const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};

const LS_DOC = 'd2studio.doc';
const LS_SETTINGS = 'd2studio.settings';

function loadSettings() {
  const defaults = {
    layout: 'dagre',
    theme: 'auto',
    pad: 60,
    appTheme: 'dark',
    sketch: false,
    center: false,
    editorWidth: 44,
  };
  try {
    return Object.assign(defaults, JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'));
  } catch {
    return defaults;
  }
}

const settings = loadSettings();

function saveSettings() {
  try {
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
  } catch { /* 隐私模式下写不进去，忽略 */ }
}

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

function download(filename, data, mime) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime || 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ── 应用状态 ───────────────────────────────────────────── */

const app = {
  d2: null,
  editor: null,
  viewer: null,
  index: { byId: new Map(), idAtLine: () => null },
  lastSVG: '',
  rendering: false,
  needsRerender: false,
  fileName: 'diagram.d2',
  dirty: false,
  lastCursor: { line: 1, col: 1 },
  /** 上一次编译实际生效的 themeID（可能来自源码里的 d2-config） */
  resolvedThemeID: null,
};

/* ── 主题 ───────────────────────────────────────────────── */

function isAppDark() {
  return document.documentElement.dataset.appTheme === 'dark';
}

/** 返回要传给编译器的 themeID；`null` 表示「跟随源码」，即不传 */
function resolvedThemeID() {
  if (settings.theme === 'source') return null;
  if (settings.theme === 'auto') return isAppDark() ? AUTO_THEME.dark : AUTO_THEME.light;
  return Number(settings.theme);
}

function buildThemeSelect() {
  const sel = $('sel-theme');
  sel.replaceChildren();
  for (const t of THEMES) {
    const opt = document.createElement('option');
    opt.value = String(t.id);
    opt.textContent = t.group ? `[${t.group}] ${t.name}` : t.name;
    sel.appendChild(opt);
  }
  sel.value = String(settings.theme);
}

/**
 * 选「跟随源码」时，主题究竟落在哪一个只能编译完才知道，
 * 所以把它挂在下拉的 tooltip 上——不然用户没法确认源码里的 d2-config 生效了没。
 */
function syncThemeHint() {
  const id = app.resolvedThemeID;
  const sel = $('sel-theme');
  if (id === null || id === undefined) {
    sel.title = '选「跟随源码」时不指定主题，交给源码里的 vars.d2-config';
    return;
  }
  const found = THEMES.find((t) => t.id === id);
  const name = found?.group ? `${found.name} · ${found.group}` : found?.name ?? `themeID ${id}`;
  sel.title = `当前生效：${name}`;
}

function applyAppTheme(dark) {
  document.documentElement.dataset.appTheme = dark ? 'dark' : 'light';
  settings.appTheme = dark ? 'dark' : 'light';
  saveSettings();
  for (const btn of document.querySelectorAll('[data-apptheme]')) {
    btn.setAttribute('aria-pressed', String((btn.dataset.apptheme === 'dark') === dark));
  }
  app.editor?.setTheme(dark);
  // 图主题选了「自动」时，跟着界面一起变
  if (settings.theme === 'auto') scheduleRender(0);
}

/* ── 编译选项 ───────────────────────────────────────────── */

function compileOptions() {
  const options = {
    sketch: settings.sketch,
    center: settings.center,
    pad: settings.pad,
    scale: 1, // 固定成自然尺寸，缩放交给预览自己处理
    noXMLTag: true,
  };
  /*
   * `layout` / `themeID` 只要传了就会盖过源码里的 `vars.d2-config`，
   * 所以选「跟随源码」时干脆不传这两个字段，让 D2 自己按源码或默认值来。
   */
  if (settings.layout !== 'source') options.layout = settings.layout;
  const themeID = resolvedThemeID();
  if (themeID !== null) options.themeID = themeID;
  return options;
}

/* ── 渲染管线 ───────────────────────────────────────────── */

/*
 * D2 的实例内部只有一个 `currentResolve` 槽位（见 sendMessage 的实现），
 * 同时发两个请求会让前一个的 promise 永远悬着。所以所有对 D2 的调用
 * 都必须走这个串行队列。
 */
let d2Queue = Promise.resolve();
function queueD2(fn) {
  const result = d2Queue.then(() => fn());
  d2Queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

let renderTimer = null;

function scheduleRender(delay = 240) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderNow, delay);
}

async function renderNow() {
  clearTimeout(renderTimer);

  // 编译期间又有改动 → 只在末尾重跑一次，避免堆积
  if (app.rendering) {
    app.needsRerender = true;
    return;
  }
  app.rendering = true;
  app.needsRerender = false;

  const source = app.editor.getDoc();
  const started = performance.now();
  const loadingTimer = setTimeout(() => $('stage-loading').removeAttribute('hidden'), 180);

  try {
    if (!source.trim()) {
      app.viewer.clear();
      app.lastSVG = '';
      $('stage-empty').removeAttribute('hidden');
      $('chip-stats').textContent = '';
      setStatus('空文档，写点什么吧');
      showProblems([]);
      return;
    }

    const { compiled, svg } = await queueD2(async () => {
      const c = await app.d2.compile(source, compileOptions());
      const s = await app.d2.render(c.diagram, c.renderOptions);
      return { compiled: c, svg: s };
    });

    app.lastSVG = svg;
    app.resolvedThemeID = compiled.renderOptions?.themeID ?? null;
    syncThemeHint();
    app.viewer.setSVG(svg, { preserveView: app.hasRenderedOnce });
    app.hasRenderedOnce = true;

    const ms = performance.now() - started;
    const shapes = compiled.diagram.shapes.length;
    const edges = compiled.diagram.connections.length;
    $('stage-empty').setAttribute('hidden', '');
    $('chip-stats').textContent = `${shapes} 个节点 · ${edges} 条连线`;
    $('status-time').textContent = `${ms.toFixed(0)} ms`;
    setStatus(`${shapes} 个节点 · ${edges} 条连线 · 已渲染`, 'ok');
    showProblems([]);
  } catch (err) {
    const problems = parseD2Error(err);
    showProblems(problems);
    const first = problems.find((p) => p.line);
    setStatus(problems[0]?.message || '编译失败', 'error');
    $('status-time').textContent = `${(performance.now() - started).toFixed(0)} ms`;
    if (!app.hasRenderedOnce) $('stage-empty').removeAttribute('hidden');
    if (first) app.editor.setErrorLines([first.line]);
    return;
  } finally {
    clearTimeout(loadingTimer);
    $('stage-loading').setAttribute('hidden', '');
    app.rendering = false;
    if (app.needsRerender) renderNow();
  }
}

/** 从 `index:3:1: 说明` 这类文本里取出行列号 */
function splitLoc(message) {
  const m = /^(.*?)(\d+):(\d+):\s*([\s\S]*)$/.exec(String(message).trim());
  if (!m) return { line: null, col: null, message: String(message).trim() };
  return { line: Number(m[2]), col: Number(m[3]), message: m[4].trim() || String(message).trim() };
}

/** 把 D2 的报错拆成「行号 + 说明」 */
function parseD2Error(err) {
  const text = String(err?.message || err || '').trim();
  if (!text) return [{ line: null, message: '未知错误' }];

  // D2 的 wasm 有时会抛出 JSON 数组，例如 [{range, errmsg}, ...]
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const out = [];
      for (const item of items) {
        const msg = item?.errmsg || item?.message;
        if (msg) out.push(splitLoc(msg));
      }
      if (out.length) return out;
    } catch { /* 不是 JSON，按纯文本继续 */ }
  }

  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line) out.push(splitLoc(line));
  }
  return out.length ? out : [{ line: null, message: text }];
}

function showProblems(problems) {
  const panel = $('problems');
  const list = $('problems-list');
  const errLines = problems.filter((p) => p.line).map((p) => p.line);

  app.editor.setErrorLines(errLines);
  if (!problems.length) {
    panel.setAttribute('hidden', '');
    list.replaceChildren();
    return;
  }

  panel.removeAttribute('hidden');
  $('problems-title').textContent =
    errLines.length ? `编译失败（${problems.length} 处问题）` : '编译失败';
  list.replaceChildren();
  for (const p of problems) {
    const li = document.createElement('li');
    const loc = document.createElement('span');
    loc.className = 'problems-loc';
    loc.textContent = p.line ? `${p.line}:${p.col}` : '—';
    const msg = document.createElement('span');
    msg.textContent = p.message;
    li.append(loc, msg);
    if (p.line) li.addEventListener('click', () => app.editor.goToLine(p.line, p.col || 1));
    list.appendChild(li);
  }
}

function setStatus(message, kind) {
  const el = $('status-msg');
  el.textContent = message;
  el.classList.toggle('error', kind === 'error');
}

/* ── 源码索引（用于双向联动） ───────────────────────────── */

const refreshIndex = debounce(() => {
  try {
    app.index = buildSourceIndex(app.editor.getDoc());
  } catch {
    app.index = { byId: new Map(), idAtLine: () => null };
  }
  syncSelectionFromCursor();
}, 150);

function syncSelectionFromCursor() {
  const id = app.index.idAtLine?.(app.lastCursor.line) ?? null;
  app.viewer.select(id || null);
}

/* ── 初始化 ─────────────────────────────────────────────── */

function init() {
  /* 编辑器 */
  const stored = localStorage.getItem(LS_DOC);
  const initial = stored != null && stored.trim() ? stored : DEFAULT_SOURCE;
  app.hasRenderedOnce = false;
  let library = null; // 图库模块（init 末尾才就绪），编辑器回调里通过它联动

  app.editor = createEditor({
    parent: $('editor-host'),
    doc: initial,
    onChange: (text) => {
      try {
        localStorage.setItem(LS_DOC, text);
      } catch { /* 忽略 */ }
      markDirty(true);
      refreshIndex();
      scheduleRender();
      // 关联了图库里的图 → 防抖自动存回，AI（MCP）随时能拿到最新源码
      library?.onLocalEdit();
    },
    onCursor: (pos) => {
      app.lastCursor = pos;
      $('status-cursor').textContent = `行 ${pos.line}，列 ${pos.col}`;
      syncSelectionFromCursor();
    },
  });

  /* 预览 */
  app.viewer = new Viewer($('stage'), $('canvas'), {
    onPick: (chain) => {
      const id = app.viewer.pickByIds(chain, app.index.byId);
      if (!id) return;
      const rec = app.index.byId.get(id);
      app.viewer.select(id);
      if (rec) app.editor.goToLine(rec.line, 1);
      setStatus(`已定位到 ${id}（第 ${rec?.line ?? '?'} 行）`);
    },
  });
  app.viewer.onZoom = (k) => {
    $('btn-zoom-fit').textContent = `${Math.round(k * 100)}%`;
  };

  refreshIndex(); // 初次建索引，光标联动从第一帧就可用

  /* 顶栏：示例 */
  const exSel = $('sel-example');
  exSel.replaceChildren();
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = '选择示例…';
  exSel.appendChild(ph);
  for (const ex of EXAMPLES) {
    const opt = document.createElement('option');
    opt.value = ex.id;
    opt.textContent = ex.name;
    exSel.appendChild(opt);
  }
  exSel.addEventListener('change', async () => {
    const ex = EXAMPLES.find((x) => x.id === exSel.value);
    if (!ex) return;
    await library?.flushPending();
    library?.unbind();
    $('doc-name').textContent = `示例·${ex.name}`;
    app.editor.setDoc(ex.source);
    markDirty(true);
    refreshIndex();
    renderNow();
    app.viewer.autoFit = true;
    toast(`已载入示例：${ex.name}`, 'ok');
    exSel.value = '';
  });

  /* 顶栏：编译器设置 */
  buildThemeSelect();
  $('sel-layout').value = settings.layout;
  $('sel-layout').addEventListener('change', (e) => {
    settings.layout = e.target.value;
    saveSettings();
    renderNow();
  });
  $('sel-theme').addEventListener('change', (e) => {
    const value = e.target.value;
    // 'auto' / 'source' 是保留值，其余才是数字主题 id
    settings.theme = value === 'auto' || value === 'source' ? value : Number(value);
    saveSettings();
    renderNow();
  });

  $('btn-sketch').setAttribute('aria-pressed', String(settings.sketch));
  $('btn-sketch').addEventListener('click', (e) => {
    settings.sketch = !settings.sketch;
    e.currentTarget.setAttribute('aria-pressed', String(settings.sketch));
    saveSettings();
    renderNow();
  });

  $('btn-center').setAttribute('aria-pressed', String(settings.center));
  $('btn-center').addEventListener('click', (e) => {
    settings.center = !settings.center;
    e.currentTarget.setAttribute('aria-pressed', String(settings.center));
    saveSettings();
    renderNow();
  });

  $('num-pad').value = String(settings.pad);
  $('num-pad').addEventListener('change', (e) => {
    settings.pad = Math.max(0, Math.min(400, Number(e.target.value) || 0));
    e.target.value = String(settings.pad);
    saveSettings();
    renderNow();
  });

  /* 顶栏：应用明暗 */
  for (const btn of document.querySelectorAll('[data-apptheme]')) {
    btn.addEventListener('click', () => applyAppTheme(btn.dataset.apptheme === 'dark'));
  }

  /* 文件操作（文件系统语义：新建/打开/保存都对着图库文件） */
  $('btn-new').addEventListener('click', () => {
    if (library?.isOnline()) {
      library.newFile();
    } else {
      // 离线：本地新建空白文档
      library?.unbind();
      app.editor.setDoc(DEFAULT_SOURCE);
      app.fileName = 'diagram.d2';
      markDirty(false);
      refreshIndex();
      renderNow();
      app.viewer.autoFit = true;
      toast('后端未运行：已新建本地空白文档', '');
    }
  });

  $('btn-open').addEventListener('click', () => {
    if (library?.isOnline()) library.focusPanel();
    else $('file-input').click();
  });
  $('file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    await library?.flushPending();
    library?.unbind();
    app.editor.setDoc(text);
    app.fileName = file.name;
    $('doc-name').textContent = file.name.replace(/\.d2$/i, '');
    markDirty(false);
    refreshIndex();
    renderNow();
    app.viewer.autoFit = true;
    toast(`已打开本地文件 ${file.name}`, 'ok');
  });

  $('btn-save').addEventListener('click', () => library?.saveCurrent());

  $('btn-download-d2').addEventListener('click', () => downloadD2());

  $('btn-svg').addEventListener('click', exportSVG);
  $('btn-png').addEventListener('click', exportPNG);
  $('btn-copy').addEventListener('click', async () => {
    if (!app.lastSVG) return;
    try {
      await navigator.clipboard.writeText(app.lastSVG);
      toast('SVG 源码已复制到剪贴板', 'ok');
    } catch {
      toast('浏览器拒绝了剪贴板访问', 'error');
    }
  });

  /* 问题面板 */
  $('btn-problems-close').addEventListener('click', () => $('problems').setAttribute('hidden', ''));

  /* 缩放控件 */
  $('btn-zoom-in').addEventListener('click', () => app.viewer.zoomBy(1.25));
  $('btn-zoom-out').addEventListener('click', () => app.viewer.zoomBy(1 / 1.25));
  $('btn-zoom-fit').addEventListener('click', () => {
    app.viewer.fit();
    toast('已适应窗口');
  });

  /* 分栏拖拽 */
  initSplitter();

  /* 快捷键 */
  initShortcuts();

  /* 全局 */
  applyAppTheme(settings.appTheme !== 'light');
  applyEditorWidth(settings.editorWidth);

  app.d2 = new D2();
  setStatus('正在加载 D2 引擎…');
  // 首次渲染完成后再问版本号：D2 实例不能并发调用，必须排在渲染之后
  renderNow().finally(() => {
    queueD2(() => app.d2.version?.())
      .then((v) => {
        const s = typeof v === 'string' || typeof v === 'number' ? String(v) : '';
        if (s) $('status-version').textContent = s;
      })
      .catch(() => {});
  });

  window.__d2studio = app; // 调试用

  /* 文件面板：图库以「文件系统」呈现（SQLite / REST / MCP 同一份数据） */
  library = initLibrary({
    getSource: () => app.editor.getDoc(),
    setSource: (text, name) => {
      app.editor.setDoc(text);
      app.fileName = (name || 'diagram') + '.d2';
      $('doc-name').textContent = name || '未命名';
      markDirty(false);
      refreshIndex();
      renderNow();
      app.viewer.autoFit = true;
    },
    onFileName: (name) => {
      if (name) {
        app.fileName = name + '.d2';
        $('doc-name').textContent = name;
      }
    },
    markDirty,
    downloadD2,
  });

  // 文档本来就会自动存进 localStorage，关页面时不必再弹「未保存」确认框
}

function markDirty(dirty) {
  app.dirty = dirty;
  const chip = $('chip-dirty');
  if (dirty) chip.removeAttribute('hidden');
  else chip.setAttribute('hidden', '');
}

/** 下载当前内容为 .d2 文件。这是「导出」动作；保存默认写回图库。 */
function downloadD2() {
  download(app.fileName, app.editor.getDoc(), 'text/plain;charset=utf-8');
  toast(`已下载 ${app.fileName}`, 'ok');
}

/* ── 导出 ───────────────────────────────────────────────── */

function ensureXMLTag(svg) {
  return /^\s*<\?xml/.test(svg) ? svg : `<?xml version="1.0" encoding="UTF-8"?>\n${svg}`;
}

function exportSVG() {
  if (!app.lastSVG) return;
  const name = app.fileName.replace(/\.d2$/, '') + '.svg';
  download(name, ensureXMLTag(app.lastSVG), 'image/svg+xml;charset=utf-8');
  toast(`已导出 ${name}`, 'ok');
}

async function exportPNG() {
  if (!app.lastSVG) return;
  const { width, height } = app.viewer.natural;
  if (!width || !height) return;

  const scale = 2;
  const url = URL.createObjectURL(new Blob([app.lastSVG], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('SVG 转图片失败'));
      im.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    // D2 一般自带底色，这里先铺一层防止透明背景在浅色看图器里糊掉。
    // 底色按上一次编译实际生效的主题来判（可能是源码 d2-config 指定的）。
    ctx.fillStyle = themeIsDark(app.resolvedThemeID) ? '#0e1116' : '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const name = app.fileName.replace(/\.d2$/, '') + `@${scale}x.png`;
    download(name, blob);
    toast(`已导出 ${name}`, 'ok');
  } catch (err) {
    toast('PNG 导出失败：' + err.message, 'error');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ── 分栏 ───────────────────────────────────────────────── */

function applyEditorWidth(percent) {
  const p = Math.max(18, Math.min(82, percent));
  settings.editorWidth = p;
  $('pane-editor').style.flex = `0 0 ${p}%`;
  const splitter = $('splitter');
  splitter.setAttribute('aria-valuenow', String(Math.round(p)));
  splitter.setAttribute('aria-valuemin', '18');
  splitter.setAttribute('aria-valuemax', '82');
  splitter.setAttribute('aria-valuetext', `源码面板占 ${Math.round(p)}%`);
}

function initSplitter() {
  const splitter = $('splitter');
  const workspace = $('workspace');

  const move = (clientX, clientY) => {
    const rect = workspace.getBoundingClientRect();
    const narrow = window.matchMedia('(max-width: 860px)').matches;
    const p = narrow
      ? ((clientY - rect.top) / rect.height) * 100
      : ((clientX - rect.left) / rect.width) * 100;
    applyEditorWidth(p);
  };

  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.classList.add('dragging');
    try {
      splitter.setPointerCapture(e.pointerId);
    } catch { /* 合成事件没有真实指针 */ }

    const onMove = (ev) => move(ev.clientX, ev.clientY);
    const onUp = () => {
      splitter.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      saveSettings();
      if (app.viewer.autoFit) app.viewer.fit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  // 方向键微调
  splitter.addEventListener('keydown', (e) => {
    const narrow = window.matchMedia('(max-width: 860px)').matches;
    const back = narrow ? 'ArrowUp' : 'ArrowLeft';
    const fwd = narrow ? 'ArrowDown' : 'ArrowRight';
    if (e.key === back) applyEditorWidth(settings.editorWidth - 2);
    else if (e.key === fwd) applyEditorWidth(settings.editorWidth + 2);
    else return;
    e.preventDefault();
    saveSettings();
    if (app.viewer.autoFit) app.viewer.fit();
  });
}

/* ── 快捷键 ─────────────────────────────────────────────── */

function initShortcuts() {
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const inEditor = e.target instanceof Node && $('editor-host').contains(e.target);

    if (mod && !e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      $('btn-save').click();
      return;
    }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      $('btn-new').click();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      exportSVG();
      return;
    }
    if (mod && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      $('btn-open').click();
      return;
    }
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      renderNow();
      return;
    }
    // 下面这些只在焦点不在编辑器里时生效，避免抢走输入
    if (inEditor || mod) return;

    if (e.key === 'f' || e.key === 'F') {
      app.viewer.fit();
      e.preventDefault();
    } else if (e.key === '+' || e.key === '=') {
      app.viewer.zoomBy(1.25);
      e.preventDefault();
    } else if (e.key === '-' || e.key === '_') {
      app.viewer.zoomBy(1 / 1.25);
      e.preventDefault();
    } else if (e.key === '0') {
      app.viewer.setZoom(1);
      e.preventDefault();
    }
  });
}

init();
