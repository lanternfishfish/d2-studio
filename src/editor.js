/**
 * 代码编辑器：CodeMirror 6 + D2 语法高亮 + 补全 + 错误行标注。
 */
import { EditorState, StateEffect, StateField, Compartment, Prec } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, highlightSpecialChars, Decoration,
} from '@codemirror/view';
import {
  defaultKeymap, history, historyKeymap, indentWithTab,
} from '@codemirror/commands';
import {
  syntaxHighlighting, HighlightStyle, indentUnit, bracketMatching, foldGutter,
} from '@codemirror/language';
import {
  autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap,
} from '@codemirror/autocomplete';
import { searchKeymap, search, highlightSelectionMatches } from '@codemirror/search';
import {
  d2StreamParser, ATTRIBUTES, SHAPES,
  tColor, tShape, tAttr, tKey, tArrow, tValue,
  tString, tNumber, tComment, tPunct, tBrace, tEnum,
} from './d2-lang.js';
import { buildSourceIndex } from './source-index.js';

/* ── 错误行标注 ─────────────────────────────────────────── */

const setErrorLines = StateEffect.define();

const errorField = StateField.define({
  create: () => ({ lines: [], deco: Decoration.none }),
  update(value, tr) {
    let lines = value.lines;
    for (const e of tr.effects) if (e.is(setErrorLines)) lines = e.value;

    const marks = [];
    for (const ln of lines) {
      if (ln < 1 || ln > tr.state.doc.lines) continue;
      marks.push(Decoration.line({ class: 'cm-error-line' }).range(tr.state.doc.line(ln).from));
    }
    return { lines, deco: Decoration.set(marks, true) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/* ── 高亮配色（跟随应用明暗主题） ───────────────────────── */

const DARK_PALETTE = {
  comment: '#566274', key: '#93c5fd', attr: '#c084fc', shape: '#5eead4',
  value: '#cbd5e1', string: '#86efac', color: '#fbbf24', number: '#fca5a5',
  arrow: '#f472b6', enm: '#fcd34d', punct: '#475569', brace: '#7d8da3',
};

const LIGHT_PALETTE = {
  comment: '#8a94a6', key: '#1d4ed8', attr: '#7c3aed', shape: '#0d9488',
  value: '#334155', string: '#15803d', color: '#b45309', number: '#b91c1c',
  arrow: '#db2777', enm: '#a16207', punct: '#a8b2c1', brace: '#64748b',
};

function buildHighlight(dark) {
  const c = dark ? DARK_PALETTE : LIGHT_PALETTE;
  return HighlightStyle.define([
    { tag: tColor, color: c.color, fontWeight: '600' },
    { tag: tShape, color: c.shape, fontStyle: 'italic' },
    { tag: tAttr, color: c.attr },
    { tag: tKey, color: c.key },
    { tag: tArrow, color: c.arrow, fontWeight: '700' },
    { tag: tValue, color: c.value },
    { tag: tString, color: c.string },
    { tag: tNumber, color: c.number },
    { tag: tComment, color: c.comment, fontStyle: 'italic' },
    { tag: tPunct, color: c.punct },
    { tag: tBrace, color: c.brace },
    { tag: tEnum, color: c.enm },
  ]);
}

function baseTheme(dark) {
  return EditorView.theme(
    {
      '&': { height: '100%' },
      '.cm-content': { caretColor: dark ? '#6c8cff' : '#3b5bdb', padding: '10px 0' },
      '.cm-gutters': { userSelect: 'none' },
      '.cm-foldGutter span': { opacity: '0.45', cursor: 'pointer' },
    },
    { dark },
  );
}

/* ── 自动补全 ───────────────────────────────────────────── */

const SHAPE_LABELS = {
  rectangle: '矩形', square: '正方形', page: '页面', parallelogram: '平行四边形',
  document: '文档', cylinder: '圆柱 / 数据库', queue: '队列', package: '包',
  step: '步骤', callout: '标注', stored_data: '存储数据', person: '人', diamond: '菱形',
  oval: '椭圆', circle: '圆', hexagon: '六边形', cloud: '云', text: '文本',
  code: '代码', class: '类图', sql_table: '数据表', image: '图片',
  sequence_diagram: '时序图', none: '无',
};

const WORD = /[\w\u0080-￿-]+/;

function d2Completions(ctx) {
  const word = ctx.matchBefore(WORD);
  if (!word && !ctx.explicit) return null;
  const from = word ? word.from : ctx.pos;
  const before = ctx.state.sliceDoc(Math.max(0, from - 80), from);
  // `xxx: ` 之后是值位 → 只补形状与枚举；否则补属性与已有节点名
  const inValue = /(^|[\s{,;])[^:{}]*:\s*[^:{}]*$/.test(before);

  const options = [];
  if (inValue) {
    for (const s of SHAPES) {
      options.push({ label: s, type: 'type', detail: SHAPE_LABELS[s] || '形状' });
    }
    for (const e of ['true', 'false', 'up', 'down', 'left', 'right', 'dagre', 'elk']) {
      options.push({ label: e, type: 'enum', detail: '枚举' });
    }
  } else {
    for (const a of ATTRIBUTES) options.push({ label: a, type: 'property', detail: '属性' });
    try {
      const { nodes } = buildSourceIndex(ctx.state.doc.toString());
      const seen = new Set();
      for (const n of nodes) {
        if (seen.has(n.id) || n.id.includes('.')) continue;
        seen.add(n.id);
        options.push({ label: n.id, type: 'variable', detail: '已定义节点', boost: -1 });
      }
    } catch { /* 源码残缺时跳过 */ }
  }

  return { from, options, validFor: /^[\w\u0080-￿-]*$/ };
}

/* ── 回车自动缩进 ───────────────────────────────────────── */

function newlineAndIndent(view) {
  const { state } = view;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  const before = state.sliceDoc(line.from, sel.head);
  const after = state.sliceDoc(sel.head, line.to);
  const indent = /^[ \t]*/.exec(line.text)[0];
  const opensBlock = /\{\s*$/.test(before);

  // 在成对的 `{ }` 之间回车 → 展开成三行
  if (opensBlock && /^\s*\}/.test(after)) {
    view.dispatch({
      changes: { from: sel.head, insert: '\n' + indent + '  \n' + indent },
      selection: { anchor: sel.head + 1 + indent.length + 2 },
      userEvent: 'input',
    });
    return true;
  }

  const insert = '\n' + indent + (opensBlock ? '  ' : '');
  view.dispatch({
    changes: { from: sel.head, insert },
    selection: { anchor: sel.head + insert.length },
    userEvent: 'input',
  });
  return true;
}

/* ── 对外 API ───────────────────────────────────────────── */

export function createEditor({ parent, doc, onChange, onCursor }) {
  const themeCompartment = new Compartment();
  let dark = true;

  const listeners = EditorView.updateListener.of((u) => {
    if (u.docChanged) onChange?.(u.state.doc.toString());
    if (u.selectionSet || u.docChanged) {
      const sel = u.state.selection.main;
      const line = u.state.doc.lineAt(sel.head);
      onCursor?.({ line: line.number, col: sel.head - line.from + 1 });
    }
  });

  const state = EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter({ openText: '⌄', closedText: '›' }),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentUnit.of('  '),
      EditorState.tabSize.of(2),
      rectangularSelection(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      EditorView.lineWrapping,
      bracketMatching(),
      closeBrackets(),
      autocompletion({ override: [d2Completions], activateOnTyping: true, icons: false }),
      search({ top: true }),
      errorField,
      Prec.highest(keymap.of([{ key: 'Enter', run: newlineAndIndent }, indentWithTab])),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
      ]),
      d2StreamParser,
      themeCompartment.of([syntaxHighlighting(buildHighlight(dark)), baseTheme(dark)]),
      listeners,
    ],
  });

  const view = new EditorView({ state, parent });

  return {
    view,
    getDoc: () => view.state.doc.toString(),
    setDoc(text) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
    },
    setErrorLines(lines) {
      view.dispatch({ effects: setErrorLines.of(lines || []) });
    },
    setTheme(nextDark) {
      dark = nextDark;
      view.dispatch({
        effects: themeCompartment.reconfigure([
          syntaxHighlighting(buildHighlight(dark)),
          baseTheme(dark),
        ]),
      });
    },
    goToLine(line, col = 1) {
      const n = Math.max(1, Math.min(line, view.state.doc.lines));
      const l = view.state.doc.line(n);
      const pos = Math.min(l.from + col - 1, l.to);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
