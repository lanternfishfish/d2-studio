// D2 渲染引擎：在主线程里直接跑官方 @terrastruct/d2 的 Go WASM。
//
// 为什么不做 worker：d2.wasm（约 22MB，含 ELK 和字体）和胶水代码全部作为
// base64 资产内嵌进程序（src/generated/embedded.ts），主线程实例化即可，
// 单次编译 ~100ms。单文件 exe（Node SEA）里没有磁盘文件可用，主线程方案
// 天然兼容，也省掉 worker 协议这一层。
//
// 注意 AGENTS.md 坑 1：D2 实例不能并发调用（内部只有一个 currentResolve 槽位），
// 这里所有调用走 enqueue() 串行队列，服务端同样适用。

import { D2_RUNTIME } from './generated/embedded.js';
import { D2Error } from './errors.js';

export { D2Error };

/** compile() 的选项。注意：不传的字段就真的不传给引擎（"跟随源码"语义，见 AGENTS.md 坑 2）。 */
export interface CompileOptions {
  layout?: 'dagre' | 'elk' | string;
  themeID?: number;
  darkThemeID?: number | null;
  sketch?: boolean;
  center?: boolean;
  pad?: number;
  scale?: number;
}

const NUMERIC_KEYS = ['themeID', 'darkThemeID', 'pad', 'scale'] as const;
const BOOL_KEYS = ['sketch', 'center'] as const;

/**
 * 从任意输入（REST body / 查询串 / MCP arguments）里挑出渲染选项并做类型转换。
 * 查询串里的值全是字符串，`themeID=200` 要转成数字；没给的字段保持 undefined。
 */
export function pickCompileOptions(input: Record<string, unknown>): CompileOptions {
  const out: Record<string, unknown> = {};
  const layout = input['layout'];
  if (typeof layout === 'string' && layout.trim()) out.layout = layout.trim();
  for (const key of NUMERIC_KEYS) {
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) out[key] = n;
  }
  for (const key of BOOL_KEYS) {
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    out[key] = value === true || value === 1 || value === '1' || value === 'true';
  }
  return out as CompileOptions;
}

export interface CompileRenderResult {
  svg: string;
  renderOptions: Record<string, unknown>;
  diagram: unknown;
  graph: unknown;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function evalInGlobal(code: string): void {
  // wasm_exec.js / elk.js 都是「顶层 var/class + 挂到 globalThis」的脚本，
  // 用 new Function 执行，和上游 d2 的做法一致。
  (new Function(code)).call(globalThis);
}

/** 从引擎抛出的 error 对象里取出可读文本（可能是 {message} 或直接是字符串）。 */
function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in (err as any)) {
    return String((err as any).message);
  }
  return String(err);
}

export class D2Engine {
  private d2: any = null;
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** 初始化（幂等）：加载胶水、ELK、实例化 WASM。首次约 0.7~1s。 */
  init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        evalInGlobal(b64ToText(D2_RUNTIME.wasmExec));
        evalInGlobal(b64ToText(D2_RUNTIME.elkJs));
        evalInGlobal(b64ToText(D2_RUNTIME.setupJs));
        const GoCtor = (globalThis as any).Go;
        if (typeof GoCtor !== 'function') {
          throw new Error('D2 引擎加载失败：wasm_exec 没有定义全局 Go');
        }
        const go = new GoCtor();
        const { instance } = await WebAssembly.instantiate(b64ToBytes(D2_RUNTIME.wasmB64), go.importObject);
        // go.run() 启动 Go main，它会一直挂着等回调；globalThis.d2 在同步阶段就位
        go.run(instance);
        this.d2 = (globalThis as any).d2;
        if (!this.d2) {
          throw new Error('D2 引擎加载失败：globalThis.d2 未出现');
        }
      })();
    }
    return this.ready;
  }

  /** 串行队列：任何一次调用失败都不影响后续调用排队。 */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async compileRaw(request: unknown): Promise<any> {
    await this.init();
    const raw = await this.d2.compile(JSON.stringify(request));
    const out = JSON.parse(raw);
    if (out?.error) throw new D2Error(errorText(out.error), out.error);
    return out.data;
  }

  private async renderRaw(request: unknown): Promise<string> {
    await this.init();
    const raw = await this.d2.render(JSON.stringify(request));
    const out = JSON.parse(raw);
    if (out?.error) throw new D2Error(errorText(out.error), out.error);
    if (typeof out.data !== 'string') throw new D2Error('D2 渲染返回异常', out);
    return new TextDecoder().decode(b64ToBytes(out.data));
  }

  /** 只编译，返回 { diagram, renderOptions, graph, fs, inputPath }。 */
  compile(source: string, options?: CompileOptions): Promise<any> {
    return this.enqueue(() =>
      this.compileRaw({ fs: { index: source }, options: options ?? {} })
    );
  }

  /** 用已编译的 diagram 渲染成 SVG。 */
  render(diagram: unknown, options: unknown): Promise<string> {
    return this.enqueue(() => this.renderRaw({ diagram, options }));
  }

  /** 编译 + 渲染一步到位（一次串行调用，少一轮往返）。 */
  compileRender(source: string, options?: CompileOptions): Promise<CompileRenderResult> {
    return this.enqueue(async () => {
      const data = await this.compileRaw({ fs: { index: source }, options: options ?? {} });
      const svg = await this.renderRaw({ diagram: data.diagram, options: data.renderOptions });
      return {
        svg,
        renderOptions: data.renderOptions,
        diagram: data.diagram,
        graph: data.graph,
      };
    });
  }

  /** 引擎版本（d2 的版本号，来自 WASM 内部）。 */
  version(): Promise<string> {
    return this.enqueue(async () => {
      await this.init();
      const out = JSON.parse(this.d2.version());
      if (out?.error) throw new D2Error(errorText(out.error), out.error);
      return out.data;
    });
  }
}

function b64ToText(b64: string): string {
  return new TextDecoder().decode(b64ToBytes(b64));
}
