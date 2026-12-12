// SVG → PNG 栅格化：用 @resvg/resvg-wasm（WASM 版，无原生依赖）。
// 胶水代码和 wasm 都作为 base64 资产内嵌（src/generated/embedded.ts），
// 单文件 exe 里也能跑。PNG 导出放浏览器端之外的第二种路径（CLI 用）。
//
// resvg 的 index.mjs 是 wasm-bindgen 生成的纯 JS（没有任何 import），
// 所以可以整段内嵌，用 data: URL 的 import() 加载成 ESM 模块再初始化。

import { RESVG } from './generated/embedded.js';

export interface RasterOptions {
  /** 放大倍数：1 = 原尺寸，2 = 两倍图 */
  scale?: number;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

let ready: Promise<any> | null = null;

async function load(): Promise<any> {
  if (!ready) {
    ready = (async () => {
      const glue = new TextDecoder().decode(b64ToBytes(RESVG.glue));
      const url = 'data:text/javascript;base64,' + Buffer.from(glue, 'utf8').toString('base64');
      const mod: any = await import(url);
      await mod.initWasm(b64ToBytes(RESVG.wasmB64));
      return mod;
    })();
  }
  return ready;
}

/** 把 D2 渲染出的 SVG 栅格化成 PNG 字节。 */
export async function svgToPng(svg: string, opts: RasterOptions = {}): Promise<Buffer> {
  const mod = await load();
  const resvg = new mod.Resvg(svg, {
    // D2 的 SVG 自带内嵌字体（@font-face base64），不需要系统字体
    font: { loadSystemFonts: false },
    fitTo: { mode: 'zoom', value: opts.scale ?? 1 },
  });
  const png = resvg.render().asPng();
  return Buffer.from(png);
}
