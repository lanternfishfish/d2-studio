/**
 * 源码索引：在 D2 源码里找出每个节点（shape / container）的 id 与行号区间。
 *
 * 这不是完整的 D2 解析器，而是一个务实的行扫描器，用来支撑
 * 「编辑器光标 ↔ 预览图元」的双向联动。它靠缩进 + 花括号配对还原节点树，
 * 并借助属性名列表把 `style: {...}`、`{shape: cylinder}` 这类样式块剔除。
 *
 * 节点可能通过三种写法出现，这里都要认：
 *   1. 键定义      `x: 标签 { ... }`
 *   2. 裸声明      `x`
 *   3. 由连线隐式声明  `a -> b`
 */
import { ATTRIBUTES } from './d2-lang.js';

const ATTR_SET = new Set(ATTRIBUTES);
const lastSegment = (key) => key.split('.').pop();

/** 去掉行尾注释（不碰字符串内的 `#`，也不把颜色字面量当注释） */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '#') {
      const m =
        /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F\w])/.exec(
          line.slice(i),
        );
      const prev = line.slice(0, i).trimEnd().slice(-1);
      if (m && [':', ',', '{', '('].includes(prev)) {
        i += m[0].length - 1; // 颜色字面量，跳过
        continue;
      }
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(s) {
  const t = s.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) {
    return t.slice(1, -1);
  }
  return t;
}

const ARROW_SPLIT = /\s*(?:<->|->|<-|--)\s*/;
const HAS_ARROW = /<->|->|<-|--/;

/** 一行是否是连线（只看 `:` 之前的部分，避免把标签里的 `-` 当成箭头） */
function edgeHead(text) {
  const head = text.split(':')[0];
  return HAS_ARROW.test(head) ? head : null;
}

/** 把一个节点引用清洗成 id */
function cleanRef(s) {
  let t = unquote(s).trim();
  // 去掉行内属性块 `x {shape: y}` 之类
  t = t.replace(/\{.*$/, '').trim();
  return t;
}

/** 一个节点的子树是否全是属性（说明它是样式块而非子图） */
function isAttrOnly(node) {
  if (!ATTR_SET.has(lastSegment(node.key))) return false;
  return node.children.every(isAttrOnly);
}

/** 这些形状把子节点当作「字段」渲染，不是真正的子图 */
const FIELD_SHAPES = new Set(['sql_table', 'class', 'sequence_diagram']);

function isFieldContainer(node) {
  return node.children.some(
    (c) => lastSegment(c.key) === 'shape' && FIELD_SHAPES.has(cleanRef(c.value || '')),
  );
}

/**
 * @param {string} source
 * @returns {{
 *   nodes: Array<{id: string, key: string, line: number, endLine: number}>,
 *   byId: Map<string, {id: string, key: string, line: number, endLine: number}>,
 *   idAtLine: (line: number) => string | null,
 * }}
 */
export function buildSourceIndex(source) {
  const lines = source.split('\n');
  const stack = []; // 打开中的块
  const roots = [];
  const edgeRefs = []; // 连线引用的节点

  const currentScope = () => stack.map((n) => n.key);

  for (let i = 0; i < lines.length; i++) {
    const text = stripComment(lines[i]);
    const trimmed = text.trim();
    if (!trimmed) continue;
    const lineNo = i + 1;

    /* 闭合括号 */
    if (trimmed.startsWith('}')) {
      let n = (trimmed.match(/}/g) || []).length;
      while (n-- > 0 && stack.length) stack.pop().endLine = lineNo;
      continue;
    }

    const head = edgeHead(trimmed);
    if (head) {
      const refs = head
        .split(ARROW_SPLIT)
        .map(cleanRef)
        .filter(Boolean);
      if (refs.length) edgeRefs.push({ refs, scope: currentScope(), line: lineNo });
      continue;
    }

    const indent = text.length - text.trimStart().length;

    let key = null;
    let value = '';
    let isBlock = false;

    const m = /^(.+?)\s*:\s*(.*)$/.exec(trimmed);
    if (m && !/[{}]/.test(m[1])) {
      key = unquote(m[1]);
      value = m[2].trim();
      isBlock = value.endsWith('{') && !value.endsWith('{}');
    } else if (/^[^:{}()\[\]"'|]+$/.test(trimmed)) {
      key = unquote(trimmed); // 裸节点声明
    }
    if (!key) continue;

    // 挂到缩进比它浅的最近一层容器下
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const node = { key, value, line: lineNo, endLine: lineNo, indent, children: [], isBlock };
    if (parent) parent.children.push(node);
    else roots.push(node);
    if (isBlock) stack.push(node);
  }

  for (const open of stack) open.endLine = lines.length;

  /* ── 建索引：跳过 style 之类的属性块 ── */
  const nodes = [];
  const byId = new Map();
  const add = (id, key, line, endLine) => {
    if (byId.has(id)) return byId.get(id); // 同一个节点可能被多次引用，保留首次声明
    const rec = { id, key, line, endLine };
    nodes.push(rec);
    byId.set(id, rec);
    return rec;
  };

  const visit = (node, parentPath) => {
    const id = parentPath ? `${parentPath}.${node.key}` : node.key;
    add(id, node.key, node.line, node.endLine);
    if (isFieldContainer(node)) return; // 表 / 类图的字段不算子节点
    for (const child of node.children) {
      if (isAttrOnly(child)) continue;
      visit(child, id);
    }
  };
  for (const r of roots) {
    if (isAttrOnly(r)) continue;
    visit(r, '');
  }

  /*
   * 连线引用的节点按 D2 的规则解析：从最内层作用域往外找，
   * 找到已声明的就用它；都找不到说明是连线隐式创建，落在最内层作用域。
   */
  for (const { refs, scope, line } of edgeRefs) {
    for (const ref of refs) {
      let resolved = null;
      for (let depth = scope.length; depth >= 0 && !resolved; depth--) {
        const candidate = scope.slice(0, depth).concat(ref).join('.');
        if (byId.has(candidate)) resolved = candidate;
      }
      const fallback = scope.length ? scope.concat(ref).join('.') : ref;
      add(resolved || fallback, lastSegment(ref), line, line);
    }
  }

  const idAtLine = (line) => {
    let best = null;
    for (const n of nodes) {
      if (line >= n.line && line <= n.endLine && (!best || n.line > best.line)) best = n;
    }
    return best ? best.id : null;
  };

  return { nodes, byId, idAtLine };
}
