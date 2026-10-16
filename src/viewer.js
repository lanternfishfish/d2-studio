/**
 * 预览视图：把 D2 渲染出的 SVG 放进一个可平移/缩放的画布里，
 * 并提供「图元 ↔ 源码」联动所需的命中测试与选中框。
 *
 * 平移缩放用 CSS transform 作用在一个 wrapper 上：
 *   屏幕坐标 = 世界坐标 * k + t
 * 这样 SVG 始终按矢量渲染，缩放到多大都清晰。
 */
const SVG_NS = 'http://www.w3.org/2000/svg';
const MIN_SCALE = 0.02;
const MAX_SCALE = 30;
const FIT_MARGIN = 0.94;
const CLICK_SLOP = 4; // 位移小于这个像素数算点击而非拖拽

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/*
 * D2 把图元的 id 以 base64url 编码后写进元素的 class
 * （因为 id 里可能有 `.`、中文等不适合做 CSS 类名的字符）。
 * 这里做一次往返校验，把 `shape`、`connection` 这类普通类名排除掉。
 */
const classIdCache = new Map();

function decodeD2Class(token) {
  if (classIdCache.has(token)) return classIdCache.get(token);
  let out = null;
  if (/^[A-Za-z0-9_-]{2,}$/.test(token) && token.length % 4 !== 1) {
    try {
      const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text && encodeD2Class(text) === token) out = text;
    } catch {
      out = null;
    }
  }
  classIdCache.set(token, out);
  return out;
}

/** 反向编码，仅用于校验 */
function encodeD2Class(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 取元素 class 里所有能解码成 D2 图元 id 的候选 */
function elementIds(el, out = []) {
  const cls = el.getAttribute?.('class');
  if (cls) {
    for (const token of cls.split(/\s+/)) {
      if (!token) continue;
      const id = decodeD2Class(token);
      if (id) out.push(id);
    }
  }
  return out;
}

export class Viewer {
  /**
   * @param {HTMLElement} stage  可视区域（overflow: hidden）
   * @param {HTMLElement} canvas 被 transform 的容器
   */
  constructor(stage, canvas, { onPick } = {}) {
    this.stage = stage;
    this.canvas = canvas;
    this.onPick = onPick;

    this.k = 1;
    this.tx = 0;
    this.ty = 0;
    this.autoFit = true;

    this.svg = null;
    this.natural = { width: 0, height: 0 };
    this.elements = new Map(); // 规范化 id -> 元素
    this.selectedId = null;
    this.selectionLayer = null;

    this._bind();
  }

  /* ── 事件绑定 ─────────────────────────────────────────── */

  _bind() {
    const { stage } = this;

    stage.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      this._drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        tx: this.tx,
        ty: this.ty,
        moved: 0,
      };
      try {
        stage.setPointerCapture(e.pointerId);
      } catch { /* 合成事件可能没有真实指针 */ }
      stage.classList.add('panning');
      e.preventDefault();
    });

    stage.addEventListener('pointermove', (e) => {
      const d = this._drag;
      if (!d || d.id !== e.pointerId) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      d.moved = Math.max(d.moved, Math.hypot(dx, dy));
      this.tx = d.tx + dx;
      this.ty = d.ty + dy;
      this.autoFit = false;
      this._apply();
    });

    const endDrag = (e) => {
      const d = this._drag;
      if (!d || d.id !== e.pointerId) return;
      this._drag = null;
      stage.classList.remove('panning');
      try {
        stage.releasePointerCapture(e.pointerId);
      } catch { /* 同上 */ }
      if (d.moved <= CLICK_SLOP) this._handleClick(e);
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    stage.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.fit();
    });

    // 容器尺寸变化时，若处于「自动适配」状态则重新适配
    this._ro = new ResizeObserver(() => {
      if (this.autoFit) this.fit();
    });
    this._ro.observe(stage);
  }

  _onWheel(e) {
    e.preventDefault();
    const rect = this.stage.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;

    if (e.shiftKey && !e.ctrlKey && !e.metaKey) {
      // Shift + 滚轮 → 水平平移
      this.tx -= e.deltaY;
      this.autoFit = false;
      this._apply();
      return;
    }
    const factor = Math.exp(-e.deltaY * (e.ctrlKey || e.metaKey ? 0.01 : 0.0018));
    this.zoomAt(cx, cy, factor);
  }

  _handleClick(e) {
    if (!this.svg || !this.onPick || !this.svg.contains(e.target)) return;
    // 从点击目标往上收集候选 id，越靠近目标越优先
    const chain = [];
    let n = e.target;
    while (n && n !== this.svg) {
      elementIds(n, chain);
      n = n.parentElement;
    }
    if (chain.length) this.onPick(chain, e);
  }

  /* ── 变换 ─────────────────────────────────────────────── */

  _apply() {
    this.canvas.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.k})`;
    this._syncSelectionRect();
    this.onZoom?.(this.k);
  }

  zoomAt(cx, cy, factor) {
    const k2 = clamp(this.k * factor, MIN_SCALE, MAX_SCALE);
    const ratio = k2 / this.k;
    if (ratio === 1) return;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.k = k2;
    this.autoFit = false;
    this._apply();
  }

  /** 以视口中心为锚点缩放 */
  zoomBy(factor) {
    this.zoomAt(this.stage.clientWidth / 2, this.stage.clientHeight / 2, factor);
  }

  /** 缩放到指定倍率（以视口中心为锚点） */
  setZoom(k) {
    this.zoomBy(clamp(k, MIN_SCALE, MAX_SCALE) / this.k);
  }

  fit() {
    if (!this.svg) return;
    const { width: w, height: h } = this.natural;
    if (!w || !h) return;
    const W = this.stage.clientWidth;
    const H = this.stage.clientHeight;
    if (!W || !H) return;

    this.k = clamp(Math.min(W / w, H / h) * FIT_MARGIN, MIN_SCALE, 4);
    this.tx = (W - w * this.k) / 2;
    this.ty = (H - h * this.k) / 2;
    this.autoFit = true;
    this._apply();
  }

  /** 把某个图元滚动到视野中央（用于「点源码 → 定位图元」） */
  centerOn(el) {
    if (!el) return;
    const box = this._bboxInViewBox(el);
    if (!box) return;
    const W = this.stage.clientWidth;
    const H = this.stage.clientHeight;
    const cx = (box.x + box.width / 2) * this.k + this.tx;
    const cy = (box.y + box.height / 2) * this.k + this.ty;
    // 已经在视野内就不动，避免每次移动光标都跳
    if (cx > 40 && cx < W - 40 && cy > 40 && cy < H - 40) return;
    this.tx += W / 2 - cx;
    this.ty += H / 2 - cy;
    this.autoFit = false;
    this._apply();
  }

  /* ── SVG 装载 ─────────────────────────────────────────── */

  /**
   * 装载新的 SVG。
   * @param {string} svgText
   * @param {{preserveView?: boolean}} [opts] 编辑时反复调用，保留用户当前的缩放位置
   * @returns {{width:number,height:number}}
   */
  setSVG(svgText, { preserveView = false } = {}) {
    const prev = { k: this.k, tx: this.tx, ty: this.ty, autoFit: this.autoFit };
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const err = doc.querySelector('parsererror');
    if (err) throw new Error('SVG 解析失败：' + err.textContent.slice(0, 200));

    const svg = doc.documentElement;
    const size = naturalSize(svg);

    // 固定成自然尺寸，后续由我们的 transform 负责缩放
    svg.setAttribute('width', String(size.width));
    svg.setAttribute('height', String(size.height));
    svg.removeAttribute('style');
    svg.setAttribute('preserveAspectRatio', 'xMinYMin meet');

    const imported = document.importNode(svg, true);
    this.canvas.replaceChildren(imported);

    this.svg = imported;
    this.natural = size;
    this.selectedId = null;
    this.selectionLayer = null;
    this._buildIdMap();

    if (preserveView && !prev.autoFit) {
      // 用户手动缩放/平移过 —— 保留视角，编辑时不跳来跳去
      this.k = prev.k;
      this.tx = prev.tx;
      this.ty = prev.ty;
      this.autoFit = false;
      this._apply();
    } else {
      this.fit();
    }
    return size;
  }

  clear() {
    this.canvas.replaceChildren();
    this.svg = null;
    this.elements.clear();
    this.selectedId = null;
    this.selectionLayer = null;
    this.natural = { width: 0, height: 0 };
  }

  _buildIdMap() {
    this.elements.clear();
    if (!this.svg) return;
    for (const el of this.svg.querySelectorAll('[class]')) {
      for (const id of elementIds(el)) {
        if (!this.elements.has(id)) this.elements.set(id, el);
      }
    }
  }

  /** 按节点 id 找对应的 SVG 元素 */
  resolve(nodeId) {
    if (!this.svg || !nodeId) return null;
    if (this.elements.has(nodeId)) return this.elements.get(nodeId);
    // 兜底：D2 的 id 是分层级的，允许用最后一段匹配
    const tail = nodeId.split('.').pop();
    if (tail !== nodeId && this.elements.has(tail)) return this.elements.get(tail);
    return null;
  }

  /** 从点击目标的候选链里挑出第一个已知节点 */
  pickByIds(chain, known) {
    for (const id of chain) {
      if (known.has(id)) return id;
      const tail = id.split('.').pop();
      if (known.has(tail)) return tail;
    }
    return null;
  }

  /* ── 选中框 ───────────────────────────────────────────── */

  select(id) {
    if (id === this.selectedId) return;
    this.selectedId = id;
    this._syncSelectionRect();
  }

  _ensureSelectionLayer() {
    if (this.selectionLayer && this.selectionLayer.isConnected) return this.selectionLayer;
    this.selectionLayer = document.createElementNS(SVG_NS, 'g');
    this.selectionLayer.setAttribute('class', 'd2-selection-layer');
    this.selectionLayer.setAttribute('pointer-events', 'none');
    this.svg.appendChild(this.selectionLayer);
    return this.selectionLayer;
  }

  _syncSelectionRect() {
    if (!this.svg) return;
    if (!this.selectedId) {
      if (this.selectionLayer) this.selectionLayer.replaceChildren();
      return;
    }
    const el = this.resolve(this.selectedId);
    if (!el) {
      if (this.selectionLayer) this.selectionLayer.replaceChildren();
      return;
    }
    const box = this._bboxInViewBox(el);
    if (!box) return;

    const layer = this._ensureSelectionLayer();
    let rect = layer.firstElementChild;
    if (!rect) {
      rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('fill', 'rgba(108,140,255,0.12)');
      rect.setAttribute('stroke', '#6c8cff');
      rect.setAttribute('stroke-width', String(1.5 / Math.max(this.k, 0.05)));
      rect.setAttribute('rx', '4');
      rect.setAttribute('vector-effect', 'non-scaling-stroke');
      layer.appendChild(rect);
    }
    const pad = 2 / Math.max(this.k, 0.05);
    rect.setAttribute('x', String(box.x - pad));
    rect.setAttribute('y', String(box.y - pad));
    rect.setAttribute('width', String(box.width + pad * 2));
    rect.setAttribute('height', String(box.height + pad * 2));
    rect.setAttribute('stroke-width', String(1.5 / Math.max(this.k, 0.05)));
  }

  /** 元素在 SVG viewBox 坐标系里的包围盒 */
  _bboxInViewBox(el) {
    if (!this.svg || !el || typeof el.getBBox !== 'function') return null;
    let bbox;
    try {
      bbox = el.getBBox();
    } catch {
      return null;
    }
    if (!bbox || (bbox.width === 0 && bbox.height === 0)) return null;

    const rootCTM = this.svg.getScreenCTM();
    const elCTM = el.getScreenCTM();
    if (!rootCTM || !elCTM) {
      return { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
    }
    const m = rootCTM.inverse().multiply(elCTM);
    const xs = [];
    const ys = [];
    for (const [x, y] of [
      [bbox.x, bbox.y],
      [bbox.x + bbox.width, bbox.y],
      [bbox.x, bbox.y + bbox.height],
      [bbox.x + bbox.width, bbox.y + bbox.height],
    ]) {
      xs.push(m.a * x + m.c * y + m.e);
      ys.push(m.b * x + m.d * y + m.f);
    }
    const x0 = Math.min(...xs);
    const y0 = Math.min(...ys);
    return { x: x0, y: y0, width: Math.max(...xs) - x0, height: Math.max(...ys) - y0 };
  }

  destroy() {
    this._ro?.disconnect();
  }
}

/** 读出 SVG 的自然尺寸（优先 width/height 属性，退回 viewBox） */
function naturalSize(svg) {
  const parse = (v) => {
    if (!v) return NaN;
    const m = /^([\d.]+)/.exec(v.trim());
    return m ? parseFloat(m[1]) : NaN;
  };
  let width = parse(svg.getAttribute('width'));
  let height = parse(svg.getAttribute('height'));
  const vb = svg.getAttribute('viewBox');
  if (vb) {
    const p = vb.trim().split(/[\s,]+/).map(Number);
    if (p.length === 4 && p.every((n) => Number.isFinite(n))) {
      if (!Number.isFinite(width) || width <= 0) width = p[2];
      if (!Number.isFinite(height) || height <= 0) height = p[3];
    }
  }
  if (!Number.isFinite(width) || width <= 0) width = 800;
  if (!Number.isFinite(height) || height <= 0) height = 600;
  return { width, height };
}
