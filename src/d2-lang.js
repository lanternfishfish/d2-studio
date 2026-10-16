/**
 * D2 的 CodeMirror 语法模式。
 *
 * D2 没有官方 Lezer 语法，这里用一个轻量的 stream tokenizer 做高亮：
 * 它不做真正的语法解析，只按上下文（当前处于「键位」还是「值位」）区分
 * 关键字、形状名、颜色字面量等，足够让编辑器读起来清楚。
 */
import { StreamLanguage } from '@codemirror/language';
import { Tag } from '@lezer/highlight';

/* 自定义标签：标准标签表达不了「颜色字面量」「形状名」这些概念 */
export const tColor = Tag.define();
export const tShape = Tag.define();
export const tAttr = Tag.define();
export const tKey = Tag.define();
export const tArrow = Tag.define();
export const tValue = Tag.define();

export const tString = Tag.define();
export const tNumber = Tag.define();
export const tComment = Tag.define();
export const tPunct = Tag.define();
export const tBrace = Tag.define();
export const tEnum = Tag.define();

/** D2 属性名（`shape:`、`style:{}` 里的键） */
export const ATTRIBUTES = [
  // 结构 / 布局
  'direction', 'label', 'near', 'shape', 'icon', 'class', 'classes', 'vars',
  'width', 'height', 'top', 'left', 'constraint', 'grid-rows', 'grid-columns',
  'grid-gap', 'vertical-gap', 'horizontal-gap', 'label-position', 'icon-position',
  'source-arrowhead', 'target-arrowhead', 'tooltip', 'link',
  // style 块
  'style', 'fill', 'fill-pattern', 'stroke', 'stroke-width', 'stroke-dash',
  'border-radius', 'shadow', '3d', 'multiple', 'double-border', 'opacity',
  'animated', 'filled', 'font', 'font-size', 'font-color', 'bold', 'italic',
  'underline', 'text-transform',
];

/** 常用形状名 */
export const SHAPES = [
  'rectangle', 'square', 'page', 'parallelogram', 'document', 'cylinder', 'queue',
  'package', 'step', 'callout', 'stored_data', 'person', 'diamond', 'oval',
  'circle', 'hexagon', 'cloud', 'text', 'code', 'class', 'sql_table', 'image',
  'sequence_diagram', 'default', 'table', 'line', 'none',
];

/** 值位上的枚举 / 保留词 */
const ENUMS = [
  'up', 'down', 'left', 'right', 'dagre', 'elk', 'sequence', 'crows-foot',
  'true', 'false', 'none', 'arrow', 'unfilled-triangle', 'triangle', 'diamond',
  'filled-diamond', 'circle', 'filled-circle', 'box', 'filled-box', 'cf-one',
  'cf-many', 'cf-one-required', 'cf-many-required', 'uppercase', 'lowercase',
  'capitalize',
];

const ATTR_SET = new Set(ATTRIBUTES);
const SHAPE_SET = new Set(SHAPES);
const ENUM_SET = new Set(ENUMS);

/*
 * 标识符：除空白与定界符外的一切字符。
 * 这样中文键名、`stroke-width`、`a.b` 路径都能当成一个词处理。
 */
const WORD_RE = /^[^\s:;,{}[\]()"'`<>#|]+/u;
const NUM_RE = /^-?(?:\d+\.?\d*|\.\d+)%?/;
const ARROWS = ['<->', '->', '<-', '--']; // 长的在前
const COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F\w])/;

/** 完整的 token 表；未列出的名字会回落到 CodeMirror 默认表 */
const tokenTable = {
  key: tKey,
  attr: tAttr,
  shape: tShape,
  color: tColor,
  arrow: tArrow,
  value: tValue,
  enum: tEnum,
  string: tString,
  number: tNumber,
  comment: tComment,
  punct: tPunct,
  brace: tBrace,
};

export const D2_TOKENS = tokenTable;

function mkState() {
  return {
    /** true 表示下一个词处于「值位」（`: ` 或箭头之后） */
    inValue: false,
    /** 是否位于多行块字符串 `|md ... |` 之中 */
    inBlockString: false,
  };
}

function token(stream, state) {
  /* ── 多行块字符串 `|md` … 单独一行 `|` ── */
  if (state.inBlockString) {
    if (stream.sol() && /^\s*\|/.test(stream.string.slice(stream.pos))) {
      stream.match(/^\s*\|/);
      state.inBlockString = false;
      return 'string';
    }
    stream.skipToEnd();
    return 'string';
  }

  if (stream.eatSpace()) return null;
  if (stream.sol()) state.inValue = false;

  const ch = stream.peek();
  const rest = stream.string.slice(stream.pos);

  /* ── 注释，或值位上的颜色字面量 ── */
  if (ch === '#') {
    const m = COLOR_RE.exec(rest);
    if (m && state.inValue && stream.pos > 0) {
      stream.pos += m[0].length;
      return 'color';
    }
    stream.skipToEnd();
    return 'comment';
  }

  /* ── 字符串 ── */
  if (ch === '"' || ch === "'" || ch === '`') {
    const quote = ch;
    stream.next();
    let escaped = false;
    while (!stream.eol()) {
      const c = stream.next();
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === quote) break;
    }
    state.inValue = true;
    return 'string';
  }

  /* ── 块字符串起始：值位上的 `|md` / `|` ── */
  if (ch === '|' && state.inValue && /^\|[A-Za-z0-9_-]*\s*$/.test(rest)) {
    stream.skipToEnd();
    state.inBlockString = true;
    return 'string';
  }

  /* ── 箭头 ── */
  for (const a of ARROWS) {
    if (rest.startsWith(a)) {
      stream.pos += a.length;
      state.inValue = false; // 箭头之后是目标节点（键位）
      return 'arrow';
    }
  }

  /* ── 数字 ── */
  const num = NUM_RE.exec(rest);
  if (num) {
    stream.pos += num[0].length;
    state.inValue = true;
    return 'number';
  }

  /* ── 标识符 ── */
  const word = WORD_RE.exec(rest);
  if (word) {
    const w = word[0];
    stream.pos += w.length;
    const followedByColon = /^[ \t]*:(?!:)/.test(stream.string.slice(stream.pos));

    if (followedByColon) {
      state.inValue = false;
      return ATTR_SET.has(w) ? 'attr' : 'key';
    }
    if (state.inValue) {
      if (SHAPE_SET.has(w)) return 'shape';
      if (ENUM_SET.has(w)) return 'enum';
      return 'value';
    }
    if (ATTR_SET.has(w)) return 'attr';
    if (SHAPE_SET.has(w)) return 'shape';
    return 'key';
  }

  /* ── 标点 ── */
  if (ch === ':' || ch === '=' || ch === ';' || ch === ',' || ch === '.') {
    stream.next();
    state.inValue = ch === ':' || ch === '=';
    return 'punct';
  }
  if ('{}[]()'.includes(ch)) {
    stream.next();
    if (ch === '{') state.inValue = true;
    if (ch === '}') state.inValue = false;
    return 'brace';
  }

  stream.next();
  return null;
}

export const d2StreamParser = StreamLanguage.define({
  name: 'd2',
  startState: mkState,
  copyState: (s) => ({ ...s }),
  token,
  tokenTable,
  languageData: {
    commentTokens: { line: '#' },
    closeBrackets: { brackets: ['(', '[', '{', '"', "'", '`'] },
  },
});
