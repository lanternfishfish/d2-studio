// 测试运行器：REST → MCP → CLI，汇总结果，有失败则退出码 1。
import { summary } from './harness.mjs';
import { restTests } from './rest.test.mjs';
import { mcpTests } from './mcp.test.mjs';
import { cliTests } from './cli.test.mjs';

process.on('unhandledRejection', (e) => {
  console.error('未捕获的异步异常：', e);
  process.exit(1);
});

try {
  await restTests();
  await mcpTests();
  await cliTests();
} catch (e) {
  console.error('测试执行异常：', e);
  process.exit(1);
}
summary();
