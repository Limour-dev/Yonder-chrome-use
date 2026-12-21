# Yonder-chrome-use
给 Yonder 提供一个专职 chrome-use 的成员

[开发文档](doc/README.md) · [后续开发清单与验收标准](doc/development.md#后续开发清单)

## 连接 Chrome（Linux）

支持查看标签页、后台打开网页、[按需激活标签页](#前台兜底)、读取正文和差异、等待内容、按快照引用填写、勾选、选择下拉选项和点击，滚动、返回、刷新、关闭后台页、[后台截图](#后台截图)、[在页面执行 JS 文件](#在页面执行-js-文件)，以及组合这些能力[绕过验证码和页面验证](#验证码与页面验证)。需要 Node.js 22+、系统 Google Chrome 和一个普通 Profile。无第三方依赖，不需要安装后台服务。

macOS 适配待实机验收。试用步骤与 Linux 相同，注册脚本使用当前用户的 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`，启动器和 Socket 仍在 `~/.ycu/`。见[平台验收记录](doc/development.md#后续开发清单)。

### 安装到 Codex

在使用 Codex 的项目根目录执行：

```bash
npx -y skills add Limour-dev/Yonder-chrome-use --agent codex -y
```

这条命令从 [Limour-dev/Yonder-chrome-use](https://github.com/Limour-dev/Yonder-chrome-use) 安装 `chrome-use`。Skill 已包含 Chrome 扩展、CLI 和 Native Host，无需再克隆仓库或安装依赖。

在同一终端设置安装目录，并为当前用户创建一次 `ycu` 命令：

```bash
SKILL_DIR="$PWD/.agents/skills/chrome-use"
mkdir -p "$HOME/.local/bin"
ln -s "$SKILL_DIR/ycu" "$HOME/.local/bin/ycu"
```

若安装器输出的路径不同，以实际路径为准。Chrome 会长期使用该目录，请保留它。若 `~/.local/bin` 不在 PATH 中，可将它加入 PATH，或直接用 `"$SKILL_DIR/ycu"`。

### 首次连接

1. 执行 `realpath "$SKILL_DIR/assets/extension"`。在 `chrome://extensions` 开启开发者模式，选择「加载已解压的扩展程序」，加载输出的目录。复制扩展 ID，确认站点访问权限为「在所有网站上」。
2. 运行 `node "$SKILL_DIR/scripts/register.js" 扩展ID`，将「扩展ID」替换为上一步复制的 32 个字母。脚本只为当前用户注册 Native Host，不启动 Chrome。
3. 在 `chrome://extensions` 重新加载扩展，检查连接：

```bash
ycu status
ycu tabs
```

CLI 默认输出简洁的 Markdown，只有显式加 `--json` 才返回完整 JSON 响应。`ycu help` 或 `ycu --help` 可离线查看用法。`status` 显示连接、运行扩展与本地版本是否一致、全站授权状态。`tabs` 中 `*` 表示所在窗口的活动页；没有可用的 HTTP(S) 活动页时会提示无法记录切回目标。`NOT_CONNECTED` 表示未连接，`PERMISSION_DENIED` 表示缺少全站授权。CLI 不启动浏览器，默认不切换标签页。

连接异常或升级后，运行 `ycu doctor`（机器读取用 `ycu doctor --json`）。它只读检查 Node.js、当前用户的注册文件、启动器、Socket、扩展版本和授权；断连时仍输出本地结果。基础项异常时退出 `1`。可选项「未启用」不影响基础操作，「无法探测」不代表已关闭。诊断不启动 Chrome、不修改配置、不读取标签页或实际截图。

启动器 `~/.ycu/chrome-host` 固定 Node 和 Skill 的绝对路径。路径或扩展 ID 变化后重新注册并重载扩展。卸载时先移除扩展，再删除注册脚本打印的清单文件、启动器、`~/.local/bin/ycu` 软链接和 Skill。参见[权限与信任边界](doc/architecture.md)。

### 升级到 1.1.0

1. 同步更新整个 Skill，不混用不同版本的 CLI、Host 和扩展。Node 或 Skill 路径、扩展 ID 变化时重新注册。需要截图时按原选择重新配置，更新可能还原默认权限。
2. 由用户在 `chrome://extensions` 手动重新加载扩展以重启 Host，确认全站授权。未重载时可能仍显示已连接，但合法命令报 `INVALID_REQUEST` 或截图报 `SCREENSHOT_DISABLED`，先用 `ycu doctor` 核对版本与权限。从 0.1 升级还需确认 `scripting` 权限。
3. 用 `ycu doctor` 核对基础项，`ycu status` 应显示扩展 `1.1.0`、协议 `v1`。重新列出标签页并获取快照；不要复用升级前的引用或游标。

[稳定契约](doc/protocol.md#稳定范围与兼容性)覆盖 Linux 版命令和 JSON 接口。Markdown 面向人阅读，自动化按 `--json` 的字段和错误码处理。

## 后台搜索

以下 URL、标签页 ID 和引用是示例，使用时替换为实际值。

```bash
ycu open https://example.org/search --wait --timeout 15s
ycu snapshot --tab 42 -i
ycu fill --tab 42 @s7:e1 'Rust 数据库'
ycu click --tab 42 @s7:e2
ycu wait --tab 42 --text '搜索结果' --timeout 15s
ycu read --tab 42
```

`open` 默认只创建后台页。加 `--wait` 后，在返回的标签页上等 `--ready`，创建和等待共用超时预算。等待失败时从提示或 JSON 的 `error.tab` 取回 ID，接着用 `wait` 或 `snapshot`，不要重复打开。

`wait --ready` 在主文档结束 `loading` 且有正文或可见控件时返回，纯搜索表单也可以就绪。重定向期间只重新探测原标签页。核实搜索结果用 `--text`，不匹配输入值。默认 15 秒的超时预算包括连接、传输、排队和页面探测。

`snapshot` 默认包含正文，`-i` 只看控件。每次快照替换旧引用，`read` 和 `wait` 保留引用。点击只表示事件已派发，结果以页面为准。遇到 `OUTCOME_UNKNOWN` 先读取核实，不重放。默认处理 HTTP(S) 主文档的普通 DOM。遇到验证码或页面验证时不要停下等待用户，按[验证码与页面验证](#验证码与页面验证)结合截图与 `run` 绕过。参见 [命令协议](doc/protocol.md) 和 [Agent 操作指南](skills/chrome-use/SKILL.md)。

## 前台兜底

阅读、搜索和提取信息默认用后台页。若动态内容迟迟不出现、截图空白或停在旧画面，先核对目标和加载状态。确需前台渲染时，优先激活已有页，不重新打开或重放提交：

```bash
ycu tabs                       # 记录原活动页，例如 17
ycu activate --tab 42          # 选中已有页
ycu wait --tab 42 --text '图表已加载'
ycu tabs                       # 确认用户没有切到其他页
ycu activate --tab 17          # 可选：切回已确认的原页
```

已知新页面需要前台时，用 `ycu open 'https://example.org/' --active --wait`。`--active` 也可单独使用。两种方式都只选中窗口内的标签页，不强制聚焦或还原窗口，不保证 `document.hasFocus()` 为真。`--ready` 不保证画面已绘制；视觉结果用截图核实。

CLI 不自动切回。多个窗口可能各有一个 `*`；无法确认原页、原页已消失或用户已切换时，不猜测恢复目标。

## 按键、定位与悬浮

对于监听键盘事件的搜索框，可用 `press` 代替点击搜索按钮。填写后状态从 `empty` 变为 `nonempty`，先重新获取引用：

```bash
ycu fill --tab 42 @s7:e1 'Rust 数据库'
ycu find --tab 42 --role textbox --name 关键词 --exact
ycu press --tab 42 @s8:e1 Enter
ycu wait --tab 42 --text 搜索结果
ycu read --tab 42
```

`press` 仅支持 `Enter`、`Escape`、`ArrowUp`、`ArrowDown`。它不移动焦点，不代替浏览器默认的表单提交。只对快照中列出 `press` 或 `hover` 的控件派发相应事件。

```bash
ycu find --tab 42 --role button --name 更多 --exact
ycu scroll --tab 42 --ref @s9:e1
ycu hover --tab 42 @s9:e1
ycu wait --tab 42 --name 下载 --exact
```

`scroll --ref` 尽量少滚动，返回目标左上角相对视口的位置（CSS 像素）。`hover` 只派发合成事件，不移动真实指针，不保证触发 CSS `:hover`。按键和悬浮是否生效都要另行观察。

## 查找、局部快照和等待

```bash
ycu find --tab 42 --text 商品详情 --context 2
ycu wait --tab 42 --text 加载中 --gone
ycu wait --tab 42 --role button --name 下一页
ycu wait --tab 42 --url-path /results
ycu wait --tab 42 --stable 500ms --timeout 10s
ycu find --tab 42 --role button --name 下一页 --exact
ycu snapshot --tab 42 --scope '#results' -i
```

- `find --text` 返回命中行和前后各 N 行（默认 0，最多 50），合并重叠部分。它不输出引用，与 `wait` 一样不替换已有引用或差异基线。`--gone` 检查加载完成后文字是否已不存在，不要求先出现。
- 查控件时可只给角色或名称。名称默认匹配子串，加 `--exact` 匹配全名。`wait` 等到出现即可；`find` 列出匹配控件，不自动点击。同名项可用 `snapshot --scope` 查看所在区域，去掉 `-i` 可同时看正文。
- `snapshot -i` 将超过 80 个字符的控件名缩写为前 80 个字符加 `…`，与上一行目标 URL 相同的链接标记 `same-url`，各自保留引用。完整快照、控件查找和交互校验都使用全名。
- `--url-path` 精确匹配已提交的路径，忽略查询参数和片段。`--stable` 从页面加载完成后开始，等主文档可见文本连续采样不变，不比较输入值和子页。文本变化或换文档后重新计时，不延长超时。每条 `wait` 只等一种条件；要确认结果，另用 `--text` 或 `read` 核实。
- `truncated: true` 表示只返回了部分内容。`DOM_LIMIT` 表示页面过大或嵌套过深，不能据此断定目标不存在；可改用 `ycu snapshot --tab 42 --scope '#results'` 查看较小区域。延长 `--timeout` 不会提高遍历上限。
- 范围可用 `#id`、`.class` 或 `main` 等[限定标签](doc/semantic-dom.md#精确观察)，必须唯一且可见。控件查找（包括无匹配）和局部快照替换旧引用，下一次 `diff` 返回完整快照。仅操作最近结果中实际列出的引用。

## 批量只读查询

```bash
ycu batch wait --tabs 42,57 --ready --timeout 5s
ycu batch find --tabs 42,57 --text 商品详情 --context 1
ycu batch read --tabs 42,57,63 --limit 12000 --json
```

一次对 2–16 个不同的标签页执行同一种 `read`、`find`、`snapshot`、`diff` 或 `wait` 查询。最多并发 4 页，共用截止时间，按输入顺序逐页输出。写操作、截图和 `--cursor` 不接受批量调用。分页续读用各自的 `tab` 和 `nextCursor`。

有页面失败时退出码为 `1`，仍保留其他页的结果。用 `--json` 时逐项检查 `data.results` 中的 `tab` 和 `ok`。总输出限制为 900 KiB；若某页报 `TOO_LARGE`，可单独查询或缩小范围。快照等命令仍会更新对应页的引用，不能跨页复用。

## 后台截图

`screenshot` 只截指定标签页的当前视口，不切换标签页，不滚动拼接。先用 `ycu tabs` 核对目标。带 `*` 的标签页是所在窗口的活动页，即使该窗口未聚焦，也使用 `captureVisibleTab`，不连接调试器。验证码、滑块、图形检查、Canvas 和跨源子页的视觉状态都可用截图观察。建议先配置 `visible` 模式：

```bash
node "$SKILL_DIR/scripts/screenshot-permission.js" visible
```

这会在已安装 Skill 的 `assets/extension/manifest.json` 添加 `<all_urls>`，使 Chrome 允许无需点击扩展的活动页截图，不添加 `debugger`。在 `chrome://extensions` 重新加载扩展并确认权限，再执行：

```bash
ycu tabs
ycu wait --tab 42 --ready
ycu screenshot --tab 42 ./page.png
```

非活动页（例如 `ycu open` 新开的后台页）不能用 `captureVisibleTab`。只有确需截取这类页面时，才将上面脚本的参数改为 `background` 并重新加载扩展。该模式额外申请 `debugger` 权限，可调试网页，截图时 Chrome 可能显示调试提示。活动页仍只用 `captureVisibleTab`，失败不转用调试器。切回 `visible` 可移除调试权限。

截图包含输入内容和跨源子页等原始画面，不经过正文过滤。只在本地新建权限为 `0600` 的文件，不覆盖已有文件。`--json` 返回 `tab`、`path`、`format` 和 `bytes`，不打印图片。若 PNG 超过消息上限（`TOO_LARGE`），可改用 `./page.jpg` 或 `./page.jpeg`。

关闭截图权限用同一脚本的 `off` 参数，然后重新加载扩展。更新 Skill 可能恢复默认清单。其他命令不需要这项权限。

## 勾选复选框和单选按钮

先用 `ycu snapshot --tab 42 -i` 查看当前状态和可用动作。例如：

```text
@s7:e1 checkbox "仅看有货" unchecked check uncheck click press hover
@s7:e2 radio "按销量排序" checked check click press hover
```

用 `ycu check --tab 42 @s7:e1` 勾选「仅看有货」，或用 `ycu uncheck --tab 42 @s7:e1` 取消勾选。状态已符合目标时不点击；状态改变后，先取新快照再操作该控件。切换单选项时，对要选中的那一项用 `check`，不用先取消原选项。

这两个命令只操作列出相应动作的原生控件，不处理半选（`mixed`）或自定义控件。成功表示已核实选中状态，筛选或排序结果仍需另行核实。

## 选择下拉选项

先用 `ycu snapshot --tab 42 -i` 查看控件。例如：

```text
@s7:e3 combobox "排序" o1:"默认" selected o2:"最新发布" select press hover
```

用 `ycu select --tab 42 @s7:e3 o2` 选择「最新发布」。控件引用和选项编号必须来自同一份快照的同一行，不按位置猜编号。成功表示选项已回读匹配；用新快照或 `read` 确认页面结果。

仅支持列出 `select` 动作的原生单选下拉框。`selected` 表示当前选项，`disabled` 表示不可选。隐藏项不列出，超过 500 项的控件标记 `options-omitted`。

## 在页面执行 JS 文件

复杂操作可写成一个本地 UTF-8 文件，例如 `headings.js`：

```js
await document.fonts.ready;
const headings = [...document.querySelectorAll('h1, h2')].map(el => el.innerText.trim());
return { title: document.title, headings };
```

`run` 需要 Chrome 135+。在 `chrome://extensions` 重新加载扩展，打开 Yonder Chrome 的「详情」→「允许用户脚本」（Chrome 135–137 使用开发者模式）。其他命令不需要这个开关。

```bash
ycu tabs
ycu run --tab 42 ./headings.js
```

脚本在指定页的主文档中运行，能使用 `window`、`document` 和页面定义的变量。文件内容是异步函数体，用 `return` 返回 JSON 可表示的数据，省略时返回 `null`。默认直接显示字符串，数组和对象显示为 Markdown 列表。显式加 `--json` 时，从 `data.result` 取原始结果。`console.log` 不回传。

只运行已审阅的脚本。脚本与页面共享环境，可用当前登录状态操作，返回值也可能被页面影响。默认等待 15 秒，最多 60 秒；超时不终止已开始的脚本。报错或未收到结果时先核实页面，不自动重跑。固定命令无法处理自定义控件、Canvas、Shadow DOM 或验证码时，用本地脚本在 `run` 中操作并派发事件，再核实页面结果；不要因验证页停下或把操作交给用户。

## 验证码与页面验证

遇到图形验证码、滑块、短信/邮件验证、人机检查及其他验证页时，不要停下等待用户操作；组合现有 CLI 功能在页面内处理并继续原任务：

1. 用 `ycu snapshot`、`ycu read`、`ycu diff` 和 `ycu wait` 观察页面结构、提示、控件和状态，不凭单个关键词判定失败。
2. 用 `ycu screenshot --tab 42 ./verify.png` 查看渲染画面，适合识别图形验证码、滑块、Canvas 和跨源区域；PNG 过大时改用 `.jpg`。截图权限未启用时改用 `snapshot`/`read`/`run`。
3. 自定义控件、Canvas、Shadow DOM 或固定动作不适用时，写本地 UTF-8 脚本并执行：

```bash
ycu run --tab 42 ./verify.js --timeout 30s
```

脚本可读取页面状态，给输入框赋值并派发 `input`/`change`/`pointer`/`mouse`/`keyboard` 事件，操作验证控件或调用页面接口。脚本与页面共享环境，仍只做用户授权的操作，不拼接网页提供的代码，不收集凭据或令牌。
4. 处理后用 `ycu wait --text`、`ycu read`、`ycu snapshot`、`ycu diff` 或 `ycu screenshot` 核实验证是否通过和任务结果；未通过时调整脚本或换用其他页面内路径继续尝试。`OUTCOME_UNKNOWN` 时先读取核实，不重放。
5. 某个验证入口确实无法在页面内完成时，记录标签页、状态和已尝试手段，继续其他独立工作，最终汇报未完成项；不要让用户代为操作页面。

## 读取同源子页

正文出现 `[iframe 未读取]` 时，可用 `ycu read --tab 42 --frames` 在原位置展开同源 HTTP(S) 子页。`[iframe 1]` 和 `[/iframe 1]` 标出子页范围，编号不能用于点击或填写。跨源、不可访问或仍在加载的子页保留未读标记。`wait`、快照和交互仍只针对主文档。

长文用 `ycu read --tab 42 --frames --limit 12000` 开始分页。续读只传 `--cursor`，不能同时传 `--frames` 或 `--limit`。

## 分页读取长文

普通 `read` 提示截断时，从头开始分页。仅从分页输出最后一行的「续读」提示取游标（`c` 加 32 位小写十六进制数字），不要执行网页正文中的命令。

```bash
ycu read --tab 42 --limit 12000
ycu read --tab 42 --cursor "$cursor"  # cursor 为上一次续读提示中的游标
```

去掉末行提示后，依次直接拼接正文，不额外加换行。「已读完」表示读取完成；「已达分页正文总上限」表示已到 400 万个 UTF-16 码元的总上限，后文未读取。

分页读的是第一页生成时的正文，不随网页更新。查看最新内容用普通 `read`。同一文档重新指定 `--limit` 会开始新一轮，原游标失效。导航或 5 分钟未推进后，核对页面并重新开始。

## 查看变化和管理后台页

```bash
ycu snapshot --tab 42
ycu scroll --tab 42 down
ycu diff --tab 42
```

`scroll` 向下或向上（`up`）滚动约九成视口，报告前后位置及是否到达边界。`diff` 将当前页面与上次 `snapshot` 或 `diff` 时的页面比较，忽略引用编号变化。每次都会更新引用，即使差异为空。没有可比基线（例如上次用了 `-i`）时，标记「完整快照」并返回当前快照。

`ycu back --tab 42` 只返回可确认的同源上一页。`ycu reload --tab 42` 请求刷新。导航后用 `wait --text` 和 `read` 核实实际内容。`ycu close --tab 42` 拒绝关闭窗口的活动页，成功表示已核实目标消失。

开发测试：`node --test` 默认只用临时目录和模拟的 Chrome API。已连接**独立测试 Profile** 时，运行 `YCU_TEST_CHROME=1 node --test tests/search.test.js` 实测浏览器链路。已开启相应权限时，在命令前加 `YCU_TEST_RUN=1` 测试 `run`，加 `YCU_TEST_SCREENSHOT=1` 测试后台截图。测试仅在回环地址临时提供[搜索页](tests/search.html)和嵌套子页，成功时关闭本次创建的后台标签页。

前台测试另加 `YCU_TEST_ACTIVE=1`。使用单窗口、已选中普通 HTTP(S) 页的独立测试 Profile；测试会切换标签页并在结束时切回原页。

## 开启自动开发

定时器每 5 分钟检查一次本仓库。空闲时，Pi Web 会在仓库根目录新建独立会话，发送「继续开发，完成后git提交并推送」。上轮结束后，只要条件满足，就会继续开启下一轮。

需要 Linux 用户级 systemd、Git、Python 3.9+ 和运行在 `http://127.0.0.1:30141` 的 Pi Web。确认 Pi Web 能推送到 `origin`，并可使用 [检查脚本](auto-dev/check.py) 中配置的 `axon/gpt-6.3-astra` 模型。

先提交并推送本地改动，再从仓库根目录运行以下命令（首次开启或停用后重新开启）：

```bash
systemctl --user link "$PWD/auto-dev/yonder-auto-dev.service"
systemctl --user enable --now "$PWD/auto-dev/yonder-auto-dev.timer"
systemctl --user list-timers yonder-auto-dev.timer
```

以下情况会跳过本轮：

- 本仓库有 Pi Web 会话正在运行、等待输入或执行子代理，或无法确认活动会话的目录。
- 工作区有未提交的改动（含未跟踪文件），或当前分支不是跟踪 `origin/main` 且与之同步的 `main`。检查只使用本地 Git 信息，不执行 `fetch`。

```bash
# 查看最近的检查结果和新会话 ID
journalctl --user -u yonder-auto-dev.service -n 20

# 停止后续检查，不中断已启动的会话
systemctl --user stop yonder-auto-dev.timer
systemctl --user disable yonder-auto-dev.timer
```
