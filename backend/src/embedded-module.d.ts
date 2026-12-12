// 生成模块的静态类型声明（src/generated/embedded.ts 由 embed-assets.mjs 生成，不入库）
declare module '*/generated/embedded.js' {
  export const D2_RUNTIME: {
    wasmExec: string; // wasm_exec.js 源码（base64）
    elkJs: string; // elk.js 源码（base64）
    setupJs: string; // setup.js 源码（base64）
    wasmB64: string; // d2.wasm（base64）
  };
  export const RESVG: {
    glue: string; // resvg-wasm 的 index.mjs（base64，纯 JS 无 import）
    wasmB64: string; // resvg index_bg.wasm（base64）
  };
  export const DIST: Record<string, string>; // dist/ 下的文件：相对路径 -> base64
  export const META: {
    appVersion: string;
    d2Version: string;
    sourceHash: string;
    generatedAt: string;
  };
}
