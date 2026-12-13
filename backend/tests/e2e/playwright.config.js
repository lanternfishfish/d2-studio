// Playwright E2E 配置：起后端（随机端口 + 临时库），用系统 Chrome 跑真实浏览器测试。
import { defineConfig } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DB = join(tmpdir(), `d2studio-e2e-${Date.now()}.db`);
const PORT = 8472;

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.js/,
  timeout: 90000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel: 'chrome', // 用系统 Chrome（Windows 一般都有；没有可改 'msedge'）
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `node ../../build/bundle.cjs serve -p ${PORT} --db "${DB}"`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 30000,
  },
});
