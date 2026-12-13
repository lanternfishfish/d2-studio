# AGENTS.md

给在本仓库工作的 AI agent 的说明。面向人类的文档在 `README.md`。

## 这是什么

**D2 Studio** —— 所见即所得的 [D2](https://d2lang.com) 架构图编辑器。
左侧写 D2 源码，右侧实时渲染，两边双向联动。

前端是**纯静态页面**：D2 编译器（WASM）在浏览器里跑，没有后端也能用，不需要联网。

v0.2 起有一个可选后端（`backend/`，Node）：图存进 SQLite，对外提供 **REST API** 和
**MCP 接口**（给 AI 用），并托管前端。后端被打成单个 exe（`backend/build/d2studio.exe`）。
v0.1 的 Rust 版（`server/`，纯离线静态服务）保留作参考。

## 目录

```
index.html            页面骨架（顶栏 / 文件面板 / 编辑器 / 预览 / 状态栏）
src/main.js           应用装配：渲染管线、文件操作、导出、快捷键、分栏
src/editor.js         CodeMirror 6：语法高亮、补全、错误行标注
src/d2-lang.js        D2 的 stream 语法模式 + 属性名/形状名表
src/source-index.js   从源码扫出节点 id 与行号区间（双向联动靠它）
src/viewer.js         预览：平移缩放、图元命中、选中框
src/examples.js       内置示例
src/themes.js         D2 主题表
src/library.js        文件面板：图库以文件系统方式存取后端 SQLite（v0.2）
src/styles.css        样式（明暗两套 CSS 变量）
server/               Rust 静态服务器（v0.1 纯离线版，保留作参考）
backend/              Node 后端（v0.2 主推）：SQLite + REST + MCP + 渲染引擎
  src/main.ts         CLI：serve（默认）/ mcp / render / export / list 子命令
  src/api.ts          Fastify：/api/diagrams CRUD、/api/render、导出、静态托管
  src/db.ts           node:sqlite 存储层
  src/d2-engine.ts    主线程跑 @terrastruct/d2 的 Go WASM（串行队列）
  src/mcp.ts          MCP stdio 服务（@modelcontextprotocol/sdk，REST 薄客户端）
  src/render-cli.ts   CLI 渲染子命令：D2 源码 → SVG / PNG
  src/raster.ts       SVG → PNG 栅格化（@resvg/resvg-wasm，内嵌）
  src/errors.ts       编译错误解析（JSON 数组或纯文本）
  scripts/embed-assets.mjs  把 d2 运行时 + dist/ 打成 base64 资产模块（生成 src/generated/）
  scripts/build-exe.mjs     esbuild + Node SEA → 单文件 exe
  scripts/smoke-test.mjs / smoke-exe-mcp.mjs   冒烟测试
dist/                 前端产物，构建生成，**不提交**
```

## 命令

```bash
npm install                                    # 装前端依赖
npm run dev                                    # 开发服务器 http://127.0.0.1:5173
npm run build                                  # 前端产物 → dist/
npm run dev:backend                            # 后端开发（backend/，8360，REST + 静态）
npm run build:exe                              # 后端打包成单文件 exe → backend/build/d2studio.exe
```

后端开发要开两个终端：`npm run dev`（前端，/api 代理到 8360）+ `npm run dev:backend`。
后端自身也可以直接访问 http://127.0.0.1:8360/ （它内嵌同一份 dist/）。

Rust 老版命令（仅 `server/` 参考）：`npm run binary` / `cargo build --release --manifest-path server/Cargo.toml`。

## 架构

### 数据流

```
CodeMirror onChange
  ├─ 源码存 localStorage
  ├─ refreshIndex()           防抖 150ms，重算源码索引
  └─ scheduleRender()         防抖 240ms
       └─ queueD2(compile + render)      ← 必须串行，见「坑 1」
            └─ SVG 字符串
                 └─ Viewer.setSVG()      保留用户当前的缩放位置
```

### 双向联动

- **光标 → 图元**：`sourceIndex.idAtLine(行号)` → `viewer.select(id)` → 在 SVG 上叠一个选中矩形
- **图元 → 光标**：点击时沿祖先链收集 class → `decodeD2Class()` 解码出节点 id → 查 `sourceIndex.byId` → `editor.goToLine()`

`src/source-index.js` 不是完整解析器，是个行扫描器（缩进 + 花括号配对）。
它认得三种节点声明：键定义 `x: {...}`、裸声明 `x`、以及**由连线隐式声明** `a -> b`；
靠属性名表把 `style: {...}` 这类样式块剔除，靠 `shape` 值把 `sql_table` / `class` 的字段剔除。

### 人和 AI 协作（文件关联 + 自动同步）

前端「文件面板」打开 / 新建一个文件后会「关联」它（文件名存 localStorage，
并同步到 URL `#/名字` 方便分享/刷新恢复）：

- 轮询 `GET /api/diagrams/{name}`（2.5s）→ source 变了且编辑器没有未推送改动 → 自动载入重渲染；
  有本地改动时不覆盖，只提醒；404（被删/改名）时取消关联并提示
- 编辑器改动 → 防抖 1.2s `PUT` 自动保存；切换文件前 `flushPending()` 先刷盘
- 顶栏「保存」= 写回当前文件（没打开文件则新建）；「.d2」按钮才是下载文件（导出语义）
- `db.ts` 开了 `PRAGMA journal_mode = WAL` + `busy_timeout = 5000`，
  serve 和 mcp 可以是两个进程同时读写同一个库

### 分发

两个版本：

- `server/src/main.rs`（v0.1，Rust）：`rust-embed` 把 `dist/` 嵌进二进制，`tiny_http` 做静态服务，
  4 个工作线程；带内容哈希的 `assets/` 走长缓存，其余 `no-cache`。
- `backend/`（v0.2，Node）：`scripts/embed-assets.mjs` 把 D2 引擎运行时 + `dist/` 全部 base64
  内嵌进 `src/generated/embedded.ts`（该文件生成、不入库），esbuild 打成单 bundle，
  再用 Node SEA + postject 注入成单文件 exe。前端 / REST / MCP / SQLite 全在一个 exe 里。

## 踩过的坑（改代码前必读）

1. **D2 实例不能并发调用。** `@terrastruct/d2` 内部只有一个 `currentResolve` 槽位，
   同时发两个请求会让先发的那个 promise **永远悬着**（没有任何报错）。
   所有调用都必须走 `main.js` 里的 `queueD2` 串行队列。

2. **`compile()` 参数会盖掉源码里的 `vars.d2-config`。** 所以「跟随源码」这个选项的实现方式是
   **干脆不传那个字段**，而不是传一个默认值。`pad` 目前还没有这个选项，永远会盖掉源码。

3. **图元 id 是 base64url 编码后写在 `class` 里的**，不是 `id` 属性。
   解码时做了往返校验，否则 `shape`、`connection` 这类普通类名会被误判成 id。

4. **D2 的 map 里逗号不是分隔符。** `{ a: 1, b: 2 }` 会被当成单个值，
   必须用换行或 `;`。

5. **D2 的报错可能是 JSON 数组**（`[{"errmsg": "index:3:1: ..."}]`），也可能是纯文本。
   `parseD2Error()` 两种都处理。

6. **这个 wasm 包里只有 `dagre` 和 `elk` 两种布局引擎。** 文档里提到的 `tala` 是商用引擎，
   没编进 npm 包，写了会直接编译失败。

7. **`shape` 是保留字段**，节点不能叫 `shape` / `Shape`，会报
   `reserved field shape does not accept composite`。

8. **`file://` 下「blob: + module worker」必定失败**，而 D2 恰好用这个方式启动引擎。
   这就是为什么要有 `server/`——它提供真正的 http origin。
   不要试图把整个应用做成单个 HTML 文件（评估过，不可行）。

9. **不要加 `beforeunload` 确认框。** 文档已经自动存 localStorage，不需要；
   而且模态弹窗会挂起渲染进程，让浏览器自动化工具的所有调用超时。

10. **页面 CSS 能改变预览里 SVG 的外观，但影响不到导出。**
    导出用的是原始 SVG 字符串（`app.lastSVG`），单独重新光栅化。
    运行时叠在 SVG 上的东西（比如选中框）因此不会进导出文件——这是特性，别"修"掉。

11. **Windows 上重编二进制前先确认没有实例在跑。** exe 被锁会报
    `failed to remove file ... 拒绝访问`；同样地，目录也改不了名。

12. **`rust-embed` 的行为随构建类型不同**：debug 从磁盘读 `dist/`，
    release 才真正嵌进二进制。

13. **`d2.compile()` 必须带 `options` 字段。** 直接传 `{fs:{index}}` 会返回
    `{"error":...}`（不报错但没结果）；`{fs:{index}, options:{}}` 才行。
    而且编译结果里是 **`renderOptions` 而不是 `options`**（npm 包的 README 写错了），
    `render()` 要用 `{diagram, options: <compile 返回的 renderOptions>}`。

14. **后端引擎在主线程跑 Go WASM，不搞 worker。** 每次编译约 100ms，走 `D2Engine.enqueue()`
    串行队列（坑 1 在服务端同样成立）。不要为了「不阻塞」引入 worker：SEA 单文件里
    worker 脚本读不到磁盘，data: URL + 22MB wasm 的复杂度不值得。

15. **`node:sqlite` 是实验性模块**，首次加载会打 `ExperimentalWarning`。`db.ts` 用动态
    `import('node:sqlite')` 加载（这样能把过滤装在加载之前），别改成静态 import。

16. **单文件 exe 的前提是零原生依赖。** 不要引入 better-sqlite3 / resvg-js / sharp 这类
    `.node` 原生模块（SEA 注入不进去）。PNG 栅格化用 **WASM 版**的
    `@resvg/resvg-wasm`（`src/raster.ts`），它的胶水是纯 JS、wasm 只有 2.4MB，
    和 d2 引擎一样 base64 内嵌进资产模块。

20. **`render` 子命令的退出码约定**：0 成功、1 编译失败（带 range 的错误打到 stderr）、
    2 输入为空或缺参数。`main.ts` 里 `render` 在通用参数解析**之前**处理，
    它的参数集（`-o/--format/--theme...`）和 serve/mcp 不共享，别合并进 parseArgs。

21. **文件名就是公开标识（name-as-id）。** 数据库内部保留自增 `id` 做物理主键，
    但 REST 路径（`/api/diagrams/{name}`）、MCP 参数、导出 URL、CLI 全部用 name；
    `db.ts` 有 `isValidName()`（禁 `/` `\`、禁 `.`/`..`、限长 120），`name` 有唯一索引
    （老库若有重复名索引会建不上，靠代码层 `exists()` 兜底返回 409）。
    **别把数字 id 再暴露给用户/agent**——那会重新引入不必要的映射层。

17. **改前端后必须重新 `npm run build` 再 `npm run build:exe`**：`dist/` 会被打进 exe，
    embed-assets.mjs 按内容哈希判断是否重新生成（内容没变会跳过）。

18. **MCP 是 REST 的薄客户端，业务逻辑不要写第二份。** `mcp.ts` 里的工具全部走
    `apiFetch()` → `{apiBase}/api/*`；`main.ts` 的 `resolveApiBase()` 负责探测运行中的
    后端（--api > D2STUDIO_API > 8360），没有就自动起一个随机端口的完整服务。
    注意 DELETE 这类空 body 请求**不要**带 `Content-Type: application/json`——
    Fastify 会报 400（Body cannot be empty...）。

19. **自动启动的 MCP 服务用 `port: 0`（随机端口）**：这样即使默认 8360 被别的进程占着
    （比如旧版 d2studio 还在跑）也不会冲突。探测失败时不会绑错端口。

## 验证改动

`npm run dev` 起服务后，在浏览器控制台里直接驱动，不用手点 UI：

```js
__d2studio.editor.setDoc('a -> b\nb -> c')   // 改代码
__d2studio.index.nodes                        // 源码索引结果
__d2studio.viewer.selectedId                  // 当前高亮的图元
__d2studio.lastSVG                            // 上次渲染的 SVG 原文
__d2studio.resolvedThemeID                    // 实际生效的主题
```

> 用自动化工具往 CodeMirror 里**逐字符**输入会被编辑器自己的智能输入改写
> （自动补括号 + 自动缩进叠加）。要灌内容请用粘贴事件或 `setDoc`。

后端验证（不需要浏览器）：

```bash
cd backend
npm test                        # 后端：REST + MCP + CLI 共 78 项断言（改后端必跑）
npm run test:e2e                # 前端：Playwright 真实浏览器 8 条用例（改前端必跑）
node scripts/smoke-test.mjs     # 起 MCP 子进程，把 8 个工具全调一遍（按文件名）
node scripts/smoke-exe-mcp.mjs  # 对 build/d2studio.exe 做同样的 MCP 冒烟
```

测试套件在 `backend/tests/`：REST（CRUD/渲染/导出/深链接/容错）、MCP（8 工具）、
CLI（list/export/render 退出码）。每个套件独立临时库 + 随机端口。
E2E 在 `backend/tests/e2e/`：Playwright 用系统 Chrome（`channel: 'chrome'`），
webServer 自动起后端；输入源码一律走 `window.__d2studio.editor.setDoc`（坑 9）。
**改后端接口先 `npm test`，改前端先 `npm run test:e2e`，全绿再提交。**

REST 快速自检：`GET /api/health`、`POST /api/render`、`GET /api/diagrams/{名字}/export.svg`。

## 约定

- 源码注释、UI 文案、文档一律中文
- 样式集中在 `styles.css`，靠 CSS 变量分「应用外壳」和「图主题」两套，互不相干
- 不要在渲染路径里放同步阻塞的操作
- 新增内置示例加进 `src/examples.js` 的 `EXAMPLES` 数组，下拉框会自动列出
