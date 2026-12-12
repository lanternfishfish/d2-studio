// CLI 渲染子命令：`d2studio render` —— 输入 D2 DSL，输出 SVG 或 PNG。
//
// 用法：
//   d2studio render 图.d2                    # 生成 图.svg（写在输入旁边）
//   d2studio render 图.d2 -o out.png          # 输出 PNG（后缀决定格式）
//   echo 'a -> b' | d2studio render - -o x.svg
//   cat 图.d2 | d2studio render --stdout > x.svg   # SVG 直接打到 stdout
//
// 渲染选项与 REST /api/render 一致（不传的字段跟随源码，见 AGENTS.md 坑 2）。

import { readFileSync, writeFileSync } from 'node:fs';
import { D2Engine, D2Error, pickCompileOptions } from './d2-engine.js';
import { parseD2Errors } from './errors.js';
import { svgToPng } from './raster.js';

export interface RenderCliOptions {
  /** 输入文件；null 或 '-' 表示读 stdin */
  input: string | null;
  /** 输出文件；null = SVG 打到 stdout */
  output: string | null;
  /** 显式指定格式；null = 按输出文件后缀猜（默认 svg） */
  format: 'svg' | 'png' | null;
  /** 强制把结果写 stdout（PNG 也允许，二进制的） */
  stdout: boolean;
  /** 传给引擎的编译选项（layout/theme/...） */
  compile: Record<string, unknown>;
}

export const RENDER_HELP = `D2 Studio —— 把 D2 源码渲染成 SVG / PNG（命令行模式）

用法:
    d2studio render [输入.d2] [-o 输出] [--format svg|png] [渲染选项...]

输入:
    第一个位置参数是 .d2 文件；不填或填 '-' 就从 stdin 读。

输出:
    -o, --output <文件>   输出文件（后缀 .svg / .png 决定格式；不填时 SVG 打到 stdout）
        --format <格式>   显式指定 svg / png（优先于后缀判断）
        --stdout          不管有没有 -o，都写 stdout（SVG 文本或 PNG 二进制）

渲染选项（不传 = 跟随源码里的 vars.d2-config）:
        --layout <引擎>   dagre | elk
        --theme <id>      主题 id（数字）
        --dark-theme <id> 深色主题 id
        --sketch          手绘风格
        --center          内容居中
        --pad <像素>      内边距
        --scale <倍数>    PNG 放大倍数（默认 1；2 = 两倍图）
  -h, --help             显示这份帮助

例子:
    d2studio render 架构.d2
    d2studio render 架构.d2 -o 架构.png --scale 2 --theme 200
    echo 'a -> b' | d2studio render --stdout
`;

interface Parsed {
  opts: RenderCliOptions;
  help: boolean;
}

export function parseRenderArgs(argv: string[]): Parsed {
  const opts: RenderCliOptions = {
    input: null,
    output: null,
    format: null,
    stdout: false,
    compile: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '-o':
      case '--output':
        opts.output = argv[++i] ?? null;
        break;
      case '--format': {
        const v = (argv[++i] ?? '').toLowerCase();
        if (v !== 'svg' && v !== 'png') throw new Error(`--format 只支持 svg / png，收到：${v}`);
        opts.format = v;
        break;
      }
      case '--stdout':
        opts.stdout = true;
        break;
      case '--layout':
        opts.compile.layout = argv[++i] ?? '';
        break;
      case '--theme':
        opts.compile.themeID = Number(argv[++i]);
        break;
      case '--dark-theme':
        opts.compile.darkThemeID = Number(argv[++i]);
        break;
      case '--sketch':
        opts.compile.sketch = true;
        break;
      case '--center':
        opts.compile.center = true;
        break;
      case '--pad':
        opts.compile.pad = Number(argv[++i]);
        break;
      case '--scale':
        opts.compile.scale = Number(argv[++i]);
        break;
      case '-h':
      case '--help':
        return { opts, help: true };
      case '-':
        opts.input = '-';
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
        if (opts.input !== null && opts.input !== '-') {
          throw new Error(`只能有一个输入文件，收到：${opts.input} 和 ${arg}`);
        }
        opts.input = arg;
    }
  }
  return { opts, help: false };
}

export async function runRender(opts: RenderCliOptions): Promise<number> {
  // 读源码
  let source: string;
  if (opts.input && opts.input !== '-') {
    source = readFileSync(opts.input, 'utf8');
  } else {
    source = readFileSync(0, 'utf8'); // stdin
  }
  if (!source.trim()) {
    console.error('  输入是空的，没有可渲染的 D2 源码');
    return 2;
  }

  const engine = new D2Engine();
  const started = performance.now();
  let result;
  try {
    result = await engine.compileRender(source, pickCompileOptions(opts.compile));
  } catch (err) {
    if (err instanceof D2Error) {
      console.error(`  编译失败：`);
      for (const issue of parseD2Errors(err.message)) {
        console.error(`    ${issue.range ?? ''}${issue.errmsg}`);
      }
      return 1;
    }
    throw err;
  }
  const elapsed = Math.round(performance.now() - started);

  const format = opts.format ?? (opts.output?.toLowerCase().endsWith('.png') ? 'png' : 'svg');

  if (format === 'png') {
    const png = await svgToPng(result.svg);
    if (opts.stdout) {
      process.stdout.write(png);
    } else if (opts.output) {
      writeFileSync(opts.output, png);
      console.error(`  已写出 ${opts.output}（${png.length} 字节，${elapsed}ms）`);
    } else {
      console.error('  PNG 输出需要 -o 指定文件，或加 --stdout 打二进制到 stdout');
      return 2;
    }
  } else {
    if (opts.stdout || !opts.output) {
      process.stdout.write(result.svg);
      if (opts.output) console.error(`  ${opts.output}（SVG ${Buffer.byteLength(result.svg)} 字节，${elapsed}ms）`);
    } else {
      writeFileSync(opts.output, result.svg);
      console.error(`  已写出 ${opts.output}（${Buffer.byteLength(result.svg)} 字节，${elapsed}ms）`);
    }
  }
  return 0;
}
