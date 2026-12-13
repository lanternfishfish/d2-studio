# D2 Studio

**所见即所得的 [D2](https://d2lang.com) 架构图编辑器：左边写代码，右边实时渲染。**

不只是编辑器——它还把图变成可被 **AI 和团队调用**的基础设施：图存进 SQLite，对外提供
REST API 和 MCP 接口，还能打包成零依赖的单文件 exe。

![D2 Studio 架构](docs/architecture.svg)

> 这张图就是 D2 Studio 自己渲染的（[源码](docs/architecture.d2)）。

## 特性

- **实时渲染**：编辑即出图，编译错误直接标在出错行上，底部问题面板点击跳转
- **双向联动**：光标停在节点上 → 预览高亮对应图元；点击预览图元 → 跳到源码定义行
- **文件面板**：图库以「文件系统」呈现——左侧面板新建 / 打开 / 保存 / 重命名 / 删除 / 搜索，
  操作语义和编辑文件一样（后端实际存在 SQLite 里）
- **REST API**：图的 CRUD、渲染、导出，任何脚本都能调
- **MCP 接口**：注册给 DSH / Claude / Cursor，AI 自己写 D2 码、渲染验证、看错误再改
- **零依赖 exe**：前端 + SQLite + REST + MCP + D2 渲染引擎（22MB WASM）全在一个文件里
- **离线可用**：不启动后端，它就是一个纯前端编辑器，设置自动存 `localStorage`
- 导出 SVG / PNG、20 个主题、手绘风格、dagre / elk 布局，快捷键齐全

## 快速上手

### 方式 A：只要编辑器（纯前端）

```bash
npm install
npm run dev        # 打开 http://127.0.0.1:5173
```

首次打开会花一两秒加载 ~8MB 的 WASM 引擎，之后每次编译都在几十毫秒量级。

### 方式 B：图库 + REST + MCP（完整版）

开发时跑两个终端：

```bash
npm install && npm run dev            # 终端 1：前端（5173，/api 自动代理到后端）
cd backend && npm install && npm run dev   # 终端 2：后端（8360）
```

打开 http://127.0.0.1:5173 ，左侧就是**文件面板**：新建文件、打开、保存都对着图库里的文件操作，
编辑内容会自动存回当前文件。

也可以直接打成一个 exe，拷到任何机器双击就能用：

```bash
npm run build          # 前端产物（必须：dist/ 会被嵌进 exe）
npm run build:exe      # → backend/build/d2studio.exe（约 130MB）
```

```text
d2studio                    # 启动：浏览器打开编辑器 + REST API（8360）
d2studio -p 9000            # 换端口
d2studio -H 0.0.0.0         # 局域网访问（注意：API 无鉴权，只在可信网络用）
d2studio mcp                # 以 MCP 服务方式运行（stdio，给 AI 用）
d2studio --db ./x.db        # 指定数据库文件（默认在系统数据目录）
```

## 给 AI 用：MCP

MCP 服务是 REST API 的**薄客户端**——每个工具背后都是一次 HTTP 调用，业务逻辑只在 REST 里有一份。
`d2studio mcp` 启动时会先探测运行中的后端（默认 `http://127.0.0.1:8360`）：

- **serve 在跑** → 直接连它（轻量，不重复加载 22MB 引擎）
- **serve 没跑** → 在本进程自动起一个完整服务（随机端口），再走本地 HTTP 调自己，
  所以单独用 `d2studio mcp` 也能工作

后端地址可用 `--api http://127.0.0.1:9000`（或环境变量 `D2STUDIO_API`）指定。

8 个工具（**文件名就是参数**，不用先查 id）：

`diagram_list` / `diagram_get` / `diagram_create` / `diagram_update` / `diagram_rename` /
`diagram_delete` / `diagram_render` / `diagram_export`

- `diagram_render {name 或 source, format: "svg"|"png", ...}` —— png 时返回 base64，多模态 AI 可直接看图
- `diagram_export {name}` —— 返回人类可打开的渲染 URL，agent 可以把链接直接发给用户
- 编译失败返回带 `range` 的 `errors`，AI 据此改源码再试

在支持 MCP 的客户端（DSH、Claude Desktop、Cursor…）里注册：

```json
{
  "mcpServers": {
    "d2studio": { "command": "C:\\path\\to\\d2studio.exe", "args": ["mcp"] }
  }
}
```

之后你可以直接说：

> 帮我画一张订单系统的架构图，用户经过网关到订单服务，订单服务读写数据库，并调用库存服务。

AI 会 `diagram_create` 存入图库、`diagram_render` 渲染成 SVG 给你看；编译报错会返回带
行号的 `errors` 列表，AI 据此修改源码再试——写 D2 码 → 出图 → 改错，全自动闭环。

### 人和 AI 协作

编辑器打开或新建一个文件后，和 AI **双向自动同步**：

- 在左侧文件面板**打开**一个文件，或**新建**一个文件 → 编辑器左上角出现「⇄ 自动同步」
- **AI 改**：AI 通过 MCP 修改这个文件 → 编辑器几秒内自动载入新版本并重新渲染，
  你马上就能看到修复效果
- **你改**：你在编辑器里的改动自动存回（防抖 1.2 秒），AI 随时能拿到最新源码
- 想断开就点那个关联 chip（打开本地 .d2 文件或载入示例也会自动断开）

典型用法：人在浏览器里打开一张图，发现渲染不对 → 对 AI 说「图 #3 的布局乱了，帮我修一下」
→ AI 通过 MCP 改完 → 你这边自动刷新看到新图。

## REST API

**文件名就是标识**——路径里直接写名字（URL 编码），和文件系统一致：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/diagrams` | 列表（`?q=` 搜索、`?tag=` 过滤、`?include=source`） |
| POST | `/api/diagrams/{文件名}` | 新建（重名 409） |
| GET | `/api/diagrams/{文件名}` | 详情（含源码） |
| PUT | `/api/diagrams/{文件名}` | 更新；body 带 `name` 表示改名（目标重名 409） |
| DELETE | `/api/diagrams/{文件名}` | 删除 |
| POST | `/api/render` | `{source 或 name, format: "svg"\|"png", layout?, themeID?, darkThemeID?, sketch?, center?, pad?, scale?}` → SVG 或 base64 PNG |
| GET | `/api/diagrams/{文件名}/export.svg` | 导出 SVG（自包含、字体内嵌） |
| GET | `/api/diagrams/{文件名}/export.png` | 导出 PNG（`?scale=2` 两倍图） |

文件名规则：不能为空、不能含 `/` 或 `\`、不能是 `.` / `..`、长度 ≤120。

**深链接（URL 直接打开对应图）**——两种入口都行，打开后会自动载入这张图并关联：

```text
http://127.0.0.1:8360/d/电商下单流程      # 路径形式（推荐分享）
http://127.0.0.1:8360/#/电商下单流程      # hash 形式
```

文件面板里每个文件的「⧉」按钮可以直接复制编辑链接；MCP 的 `diagram_export` 也会返回
`editorUrl`，agent 改完图把链接发给用户，点开就是这张图。

```bash
# 新建
curl -X POST 'http://127.0.0.1:8360/api/diagrams/%E8%AE%A2%E5%8D%95%E7%B3%BB%E7%BB%9F' \
  -H 'Content-Type: application/json' \
  -d '{"name":"订单系统","tags":["架构"],"source":"用户 -> 订单服务 -> 数据库"}'

# 渲染成 PNG（base64）
curl -X POST http://127.0.0.1:8360/api/render \
  -H 'Content-Type: application/json' \
  -d '{"source":"用户 -> 网关","format":"png","scale":2}'

# 分享链接（浏览器直接打开）
# http://127.0.0.1:8360/api/diagrams/订单系统/export.svg
```

渲染选项沿用「跟随源码」语义：不传 `layout` / `themeID` 就交给源码里的 `vars.d2-config`
（和前端行为一致）。编译失败返回 `422` + `errors[]`，每条带 `range` 和 `errmsg`。

## 命令行：渲染 D2 → SVG / PNG

不启动服务也能渲染——输入 D2 源码，输出 SVG 或 PNG（适合脚本、CI、AI 工具）：

```bash
d2studio render 架构.d2                                # 生成 架构.svg
d2studio render 架构.d2 -o 架构.png --scale 2 --theme 200   # 两倍图 PNG
echo 'a -> b' | d2studio render --stdout               # SVG 打到 stdout，可接管道
```

也可以直接对图库里的**文件**操作（按名字，和 REST/MCP 一致）：

```bash
d2studio list                                  # 列出图库文件
d2studio list --tag 架构                       # 按标签过滤
d2studio export 电商下单流程 -o 电商.png --scale 2   # 渲染库里的文件
```

选项：`--layout dagre|elk`、`--theme <id>`、`--dark-theme <id>`、`--sketch`、`--center`、
`--pad <px>`、`--scale <倍数>`（PNG 放大，默认 1）。不传的选项跟随源码里的
`vars.d2-config`。编译失败退出码 1，带行号的错误打到 stderr。

## 功能细节

**编辑**

- CodeMirror 6 编辑器，带 D2 语法高亮（区分键名、属性、形状名、颜色字面量、连线箭头）、
  行号、代码折叠、括号匹配、查找替换、多光标
- 输入联想：属性名、形状名、以及文档里已经定义过的节点名
- 回车自动缩进，`{ }` 之间回车自动展开成三行

**预览**

- 编辑时实时重渲染（防抖 240ms，并做了串行化，避免编译请求互相覆盖）
- 滚轮缩放（以光标为锚点）、拖拽平移、双击或按 `F` 适应窗口
- 编辑过程中保留你当前的缩放位置，不会每敲一个字就被拉回全图

**导出与设置**

- 导出 SVG / PNG（2 倍图，字体已内嵌）、下载 `.d2` 文件、复制 SVG 源码
- 布局引擎：dagre / elk / **跟随源码**；20 个内置主题，可选「自动」（跟随界面明暗）
- 手绘风格（sketch）、内容居中、内边距可调；界面明暗切换

**快捷键**

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/⌘ + S` | 保存为 `.d2` 文件 |
| `Ctrl/⌘ + Shift + S` | 导出 SVG |
| `Ctrl/⌘ + O` | 打开文件 |
| `Ctrl/⌘ + Enter` | 立刻重新渲染（跳过防抖） |
| `F` / `+` / `-` / `0` | 适应窗口 / 放大 / 缩小 / 100% |

## 构建与打包

```bash
npm install                # 仓库根目录
npm run build              # 前端产物 → dist/
npm run build:exe          # 后端打成单文件 exe → backend/build/d2studio.exe
```

`build:exe` 的完整流水线：`embed-assets`（把 D2 引擎运行时和 `dist/` 内嵌成 base64 资产）→
esbuild 打成单 bundle → Node SEA + postject 注入。改完前端记得先 `npm run build` 再
`npm run build:exe`。

## 测试

```bash
cd backend
npm test            # 后端：REST + MCP + CLI 共 78 项断言（独立临时库 + 随机端口）
npm run test:e2e    # 前端：Playwright 真实浏览器 8 条用例（新建/打开/重命名/删除/
                    #        深链接/自动保存/快捷键/离线降级）
```

E2E 用系统 Chrome（`channel: 'chrome'`），自动起一个后端实例，不需要手动准备环境。

**历史版本**：v0.1 的 `server/`（Rust）是一个纯离线静态服务版（约 8.7MB 的
`d2studio.exe`，`npm run binary` 构建），保留作参考；当前主推 `backend/`（Node）。

## 代码结构

```
index.html            界面骨架
src/main.js           应用装配：渲染管线、文件操作、导出、快捷键
src/editor.js         CodeMirror 6 编辑器（高亮、补全、错误行标注）
src/d2-lang.js        D2 的 stream 语法模式 + 属性名/形状名表
src/source-index.js   从源码里扫出节点 id 与行号区间（双向联动用）
src/viewer.js         预览：平移缩放 + 图元命中选择框
src/examples.js       内置示例
src/themes.js         D2 主题表
src/library.js        图库面板（存/取后端 SQLite）
src/styles.css        样式（明暗两套 CSS 变量）
backend/              后端（Node）：SQLite + REST + MCP + 渲染引擎
  src/main.ts         CLI 入口（serve / mcp）
  src/api.ts          REST 路由 + 静态托管
  src/db.ts           SQLite 存储（node:sqlite）
  src/d2-engine.ts    D2 渲染引擎（主线程跑 Go WASM，串行队列）
  src/mcp.ts          MCP stdio 服务
  scripts/            资产内嵌 / exe 打包 / 冒烟测试
docs/                 文档配图（architecture.d2 是渲染它的 D2 源码）
```

## 开发者笔记

完整的坑清单在 [AGENTS.md](AGENTS.md)，几个关键的：

- **D2 实例不能并发调用**，所有调用走串行队列（前端 `queueD2`，后端 `D2Engine.enqueue`）。
- **传了的选项会盖掉源码**：`layout` / `themeID` 只要出现在 `compile()` 参数里就压过
  `vars.d2-config`，所以「跟随源码」的实现是**干脆不传**。
- **`d2.compile()` 必须带 `options` 字段**，且编译结果里的字段叫 `renderOptions` 而不是
  `options`（npm 包 README 写错了，实测为准）。
- **单文件 exe 的前提是零原生依赖**：SQLite 用 `node:sqlite`、PNG 导出放浏览器端，
  服务端只出 SVG——SEA 注入不进去 `.node` 原生模块。
