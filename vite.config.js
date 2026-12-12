import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      // 开发时把 /api 转给后端（默认端口 8360，可用环境变量覆盖）
      '/api': {
        target: process.env.D2STUDIO_API || 'http://127.0.0.1:8360',
        changeOrigin: false,
      },
    },
  },
  build: {
    // D2 的浏览器包把 wasm 内联在一个 ~8MB 的 chunk 里，
    // 这里放宽 chunk 体积警告阈值。
    chunkSizeWarningLimit: 12000,
  },
});
