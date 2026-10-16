# D2 Studio

一个所见即所得的 [D2](https://d2lang.com) 架构图编辑器：**左边写代码，右边实时渲染**。

D2 编译器通过官方 npm 包 [`@terrastruct/d2`](https://www.npmjs.com/package/@terrastruct/d2) 的
WASM 版本在浏览器里跑（Web Worker 里，不阻塞界面），所以整个应用是纯静态的，不需要任何后端。

## 快速开始

```bash
npm install
npm run dev        # http://127.0.0.1:5173
```

打包：

```bash
npm run build      # 产物在 dist/
npm run preview
```

> 首次打开会花一两秒加载 ~8MB 的 WASM 引擎（其中包含内嵌字体），之后每次编译都在几十毫秒量级。

## 打包成单文件二进制

前端和 D2 引擎整个嵌进一个可执行文件里，拷到任何机器上双击就能用，
不需要 Node、不需要联网、不需要额外文件。

```bash
npm run binary        # = vite build + cargo build --release
```

产物：`server/target/release/d2studio`（Windows 下是 `d2studio.exe`），约 8.7 MB。

```bash
d2studio                  # 把地址打印出来，自己在浏览器里打开（不会自动弹窗）
d2studio -p 9000          # 换端口
d2studio -H 0.0.0.0       # 允许局域网访问（比如用手机看）
d2studio --help
```

端口被占用时会自动往后找一个空闲的，并告诉你实际用的是哪个。

> 这个二进制只做静态文件服务。D2 的编译全部在浏览器里由 WASM 完成，
> 所以它没有（也不需要）任何后端接口，也没有 `render` 之类的离线转换命令。

#### 为什么不做成单文件 HTML

试过，也被否决了。页面本身确实可以内联成一个 8.2 MB 的 `.html` 双击打开，
但 `file://` 下有个死结：D2 的浏览器包用
`new Worker(URL.createObjectURL(blob), { type: 'module' })` 启动引擎，
而**「blob: + module worker」这一种组合在 `file://` 下必然失败**
（实测：blob+classic、data+classic、data+module 都能跑，只有它不行）。

绕过去的办法是打补丁——替换全局 `Blob`/`Worker`，把 worker 源码改从 `data:` URL 加载，
实测可行。但有三个代价：

1. `data:` URL 有体积上限（实测 0.7 MB 通过、2 MB 失败），而 D2 的 worker 源码
   现在是 0.90 MB，**余量不到一倍**，上游稍一变大就会静默失效。
2. 补丁押在 D2 的内部实现上，上游一改就断。
3. `file://` 下 localStorage 按文件路径隔离，改名或挪位置就丢配置。

二进制没有这些问题——它有真正的 http origin，一行补丁都不需要。

## 功能

**编辑**

- CodeMirror 6 编辑器，带 D2 语法高亮（区分键名、属性、形状名、颜色字面量、连线箭头）、
  行号、代码折叠、括号匹配、查找替换、多光标
- 输入联想：属性名、形状名、以及文档里已经定义过的节点名
- 回车自动缩进，`{ }` 之间回车自动展开成三行
- 编译错误直接标在出错行上，底部问题面板可点击跳转

**预览**

- 编辑时实时重渲染（防抖 240ms，并做了串行化，避免编译请求互相覆盖）
- 滚轮缩放（以光标为锚点）、拖拽平移、双击或按 `F` 适应窗口
- 编辑过程中保留你当前的缩放位置，不会每敲一个字就被拉回全图

**双向联动**

- 光标停在某个节点上 → 预览里高亮对应图元
- 点击预览里的图元 → 编辑器跳到它的定义行

（D2 把节点 id 以 base64url 编码后写进 SVG 元素的 class，`src/viewer.js` 里做了解码。）

**导出与设置**

- 导出 SVG / PNG（2 倍图，字体已内嵌）、复制 SVG 源码、打开与保存 `.d2` 文件
- 布局引擎：dagre / elk / **跟随源码**
- 20 个内置主题，可选「自动」（跟随界面明暗）或「跟随源码」
- 手绘风格（sketch）、内容居中、内边距可调
- 界面明暗切换，源码与设置自动存进 `localStorage`

**快捷键**

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/⌘ + S` | 保存为 `.d2` 文件 |
| `Ctrl/⌘ + Shift + S` | 导出 SVG |
| `Ctrl/⌘ + O` | 打开文件 |
| `Ctrl/⌘ + Enter` | 立刻重新渲染（跳过防抖） |
| `F` / `+` / `-` / `0` | 适应窗口 / 放大 / 缩小 / 100% |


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
src/styles.css        样式（明暗两套 CSS 变量）
```

### 几个实现上的坑

- **D2 实例不能并发调用。** `@terrastruct/d2` 内部只有一个 `currentResolve` 槽位，
  同时发两个请求会让先发的那个 promise 永远悬着。所有调用都走 `main.js` 里的
  `queueD2` 串行队列。
- **传了的选项会盖掉源码。** `layout` / `themeID` 只要出现在 `compile()` 的参数里，
  就会压过源码中的 `vars.d2-config`。所以「跟随源码」这个选项的实现方式是
  **干脆不传这两个字段**，而不是传一个「默认值」。
- **D2 的 map 里逗号不是分隔符。** `{ a: 1, b: 2 }` 会被当成单个值，必须用换行或 `;`。
- **图元 id 是编码过的。** D2 不写 `id` 属性，而是把 id 做 base64url 编码后放进 `class`
  （因为 id 里可能有 `.`、中文等）。解码时做了往返校验，免得把 `shape`、`connection`
  这类普通类名也当成 id。
- **SVG 缩放用 CSS transform 而不是改 viewBox**，这样矢量渲染始终清晰，坐标换算也简单：
  `屏幕坐标 = 世界坐标 × k + t`。
