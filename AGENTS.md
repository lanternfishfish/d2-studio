# AGENTS.md

给在本仓库工作的 AI agent 的说明。面向人类的文档在 `README.md`。

## 这是什么

**D2 Studio** —— 所见即所得的 [D2](https://d2lang.com) 架构图编辑器。
左侧写 D2 源码，右侧实时渲染，两边双向联动。

前端是**纯静态页面**：D2 编译器（WASM）在浏览器里跑，没有后端、不需要联网。
分发方式是把这个页面整个嵌进一个 Rust 二进制（`server/`），它只做静态文件服务。

## 目录

```
index.html            页面骨架（顶栏 / 编辑器容器 / 预览容器 / 状态栏）
src/main.js           应用装配：渲染管线、文件操作、导出、快捷键、分栏
src/editor.js         CodeMirror 6：语法高亮、补全、错误行标注
src/d2-lang.js        D2 的 stream 语法模式 + 属性名/形状名表
src/source-index.js   从源码扫出节点 id 与行号区间（双向联动靠它）
src/viewer.js         预览：平移缩放、图元命中、选中框
src/examples.js       内置示例
src/themes.js         D2 主题表
src/styles.css        样式（明暗两套 CSS 变量）
server/src/main.rs    Rust 静态服务器，把 dist/ 嵌进二进制
dist/                 前端产物，构建生成，**不提交**
```

## 命令

```bash
npm install                                    # 装前端依赖
npm run dev                                    # 开发服务器 http://127.0.0.1:5173
npm run build                                  # 前端产物 → dist/
npm run binary                                 # vite build + cargo build --release
cargo build --release --manifest-path server/Cargo.toml   # 只重编 Rust
```

产物：`server/target/release/d2studio.exe`（约 8.7 MB）。

**改 Rust 之前先跑一次 `npm run build`** —— `dist/` 必须存在，否则 `rust-embed` 编译不过。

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

### 分发

`server/src/main.rs` 用 `rust-embed` 把 `dist/` 嵌进二进制，`tiny_http` 提供静态服务。
4 个工作线程；带内容哈希的 `assets/` 走长缓存，其余 `no-cache`。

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
   不要试图把整个应用做成单个 HTML 文件（评估过，见 README 的说明）。

9. **不要加 `beforeunload` 确认框。** 文档已经自动存 localStorage，不需要；
   而且模态弹窗会挂起渲染进程，让浏览器自动化工具的所有调用超时。

10. **页面 CSS 能改变预览里 SVG 的外观，但影响不到导出。**
    导出用的是原始 SVG 字符串（`app.lastSVG`），单独重新光栅化。
    运行时叠在 SVG 上的东西（比如选中框）因此不会进导出文件——这是特性，别"修"掉。

11. **Windows 上重编二进制前先确认没有实例在跑。** exe 被锁会报
    `failed to remove file ... 拒绝访问`；同样地，目录也改不了名。

12. **`rust-embed` 的行为随构建类型不同**：debug 从磁盘读 `dist/`，
    release 才真正嵌进二进制。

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

## 约定

- 源码注释、UI 文案、文档一律中文
- 样式集中在 `styles.css`，靠 CSS 变量分「应用外壳」和「图主题」两套，互不相干
- 不要在渲染路径里放同步阻塞的操作
- 新增内置示例加进 `src/examples.js` 的 `EXAMPLES` 数组，下拉框会自动列出
