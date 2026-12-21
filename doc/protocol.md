# CLI 与通信协议 v1

[返回索引](README.md) · [页面语义](semantic-dom.md)

约定：命令名 `ycu`。默认在 stdout 输出简洁的 Markdown，除诊断报告和批量查询的逐页错误外，错误以 `错误码: 消息` 写入 stderr。仅显式加 `--json` 时，stdout 输出一个完整的 JSON 响应（包括错误）。所有针对已有页面的命令必须显式指定 `--tab ID`（批量查询用 `--tabs ID,ID,…`），没有隐式「最近使用页」。

## 稳定范围与兼容性

1.1.0 稳定范围是 Linux 上的单用户、单普通 Chrome Profile、Node.js 22+ 及下表全部命令。活动页截图默认开启，`run` 和后台截图仍需各自的可选能力。稳定接口包括命令参数、JSON 字段含义、错误码、退出码、截止时间和引用规则，不包括提示文案、Markdown 排版、页面内容或网站的业务结果。产品版本与传输协议版本独立，1.1.0 沿用 `v:1`。

- **参数**：标签页 ID 为 0–2147483647 的十进制整数；不接受重复选项、未知字段或没有目标的页面命令。`-i` 等价于 `--interactive`。`--` 后按位置参数处理，例如传入字面量 `--json`。所有命令默认 15 秒，只有 `wait`、`run`、`open --wait`、`batch` 接受 `--timeout`（1–60000 毫秒）。
- **结果**：JSON 成功为 `{v,id,ok:true,data}`，失败为 `{v,id,ok:false,error:{code,message}}`。诊断和批量查询运行失败仍可含 `data`；已创建页面的等待错误含 `error.tab`。`0` 表示成功，`2` 表示 CLI 参数错误或本地 `SCRIPT_FILE_ERROR`，其他错误为 `1`，包括远端 `INVALID_REQUEST` 和文件超限。CLI 组合输出不可直接当作传输响应。
- **引用**：只使用该标签页当前主文档最近一次成功 `snapshot`、控件 `find` 或 `diff` 中实际列出的新引用。即使无匹配或无变化也替换整组引用；差异中的删除行不可操作。`read`、正文 `find`、`wait` 和截图不替换引用。动作前复核节点、范围、上下文和状态；操作后页面可能已变。导航、同文档历史项变化和换文档都会使旧引用和分页游标失效。响应丢失后先重新观察，不自动重放写操作。
- **升级**：保留旧 v1 中仍符合本表的请求形状，包括省略 `deadlineMs` 的请求，不承诺跨版本混装。0.9.1 前的端点不识别截止时间，早于 0.13.0 的端点不支持 `doctor`，早于 1.1.0 的端点不支持 `open --active` 和 `activate`；未知动作、字段和错误码不会被静默忽略。按[升级步骤](../README.md#升级到-110)同步更新后重新握手。

## 命令面

| 阶段 | 命令 | 成功结果 |
| --- | --- | --- |
| CLI | `help`、`--help` 或 `-h` | 离线查看用法；加 `--json` 时帮助文本在 `data.markdown` |
| P0 | `status` | 扩展往返握手，协议版本和扩展版本；Markdown 同时核对本地版本 |
| D1 | `doctor` | 只读检查本地配置和已连接扩展的能力，断连时保留本地报告 |
| P0 | `tabs` | 可操作的 HTTP(S) 标签页 ID、标题、脱敏 URL、是否前台 |
| P1 | `open URL [--active]` | 新页的 `tab`，默认后台，不表示页面已加载 |
| O6 | `open URL [--active] --wait [--timeout 15s]` | 在新页上等 `--ready`，返回 `tab`、`condition`、`elapsedMs` |
| 1.1 | `activate --tab ID` | 在所在窗口选中指定页，返回 `tab`、`active: true` |
| O7 | `batch ACTION --tabs ID,ID,… [查询参数] [--timeout 15s]` | 同一种查询的逐页结果或错误 |
| P1 | `snapshot --tab ID [-i] [--scope SELECTOR]` | Markdown、快照 ID；`-i` 仅交互元素 |
| O1 | `find --tab ID [--role ROLE] [--name NAME [--exact]]` | 匹配的控件快照；角色、名称至少给一个 |
| O2 | `find --tab ID --text TEXT [--context N]` | 命中正文及上下文，不改变已有引用 |
| P1 | `read --tab ID` | 可读正文，不改变已有引用 |
| P1 | `wait --tab ID (--ready 或 --text TEXT [--gone]) [--timeout 15s]` | 实际满足的条件与耗时 |
| O4 | `wait --tab ID [--role ROLE] [--name NAME [--exact]] [--timeout 15s]` | 等到至少一个匹配控件，不返回引用 |
| O5 | `wait --tab ID (--url-path PATH 或 --stable 500ms) [--timeout 15s]` | 等到路径匹配或主文档可见文本稳定 |
| P1 | `fill --tab ID REF TEXT` | 允许的普通输入框已回读匹配，响应不回显值 |
| P1 | `click --tab ID REF` | `dispatched` 表示已派发；业务结果另查 |
| P2 | `read --tab ID --limit N` 或 `read --tab ID --cursor TOKEN` | 开始分页或续读固定正文，不改变引用 |
| P2 | `read --tab ID --frames [--limit N]` | 就地展开可读的同源 HTTP(S) 子页正文 |
| P2 | `diff --tab ID` | 相对最近快照的语义变化及新快照 ID |
| P2 | `scroll --tab ID up` 或 `scroll --tab ID down` | 前后滚动位置或已到边界 |
| P2 | `back`、`reload`、`close`（均需 `--tab ID`） | 导航请求状态或经核实已关闭 |
| P2 | `run --tab ID FILE [--timeout 15s]` | 等待本地脚本在指定页执行，返回 `result` |
| P2 | `select --tab ID REF OPTION` | 原生单选下拉框的选项已回读匹配 |
| P2 | `check --tab ID REF` / `uncheck --tab ID REF` | 选中原生复选框或单选按钮，或取消复选框勾选；回读核实 |
| P2 | `screenshot --tab ID FILE` | 保存指定页当前视口，后缀为 `.png`、`.jpg` 或 `.jpeg`。活动页默认可用，[后台截图](../README.md#后台截图)需单独开启 |
| I1 | `press --tab ID REF KEY` | 派发合成按键；`KEY` 只接受 `Enter`、`Escape`、`ArrowUp`、`ArrowDown` |
| I2 | `scroll --tab ID --ref REF` | 按引用滚动，返回目标相对视口的位置；与 `up`、`down` 互斥 |
| I3 | `hover --tab ID REF` | 派发合成悬浮事件；菜单是否出现另查 |

P0 的 `status` 和 `tabs` 均使用 `params: {}`，不接受 `tab`。成功响应的 `v` 为协议版本。`status` 的 `data` 为 `{"extensionVersion":"1.1.0","siteAccess":true}`。缺少全站权限时仍可握手，`siteAccess` 为 `false`，`tabs` 返回 `PERMISSION_DENIED`。

版本不匹配不改变 `status` 的握手结果、退出码和 JSON 结构。Markdown 会列出运行版本、本地版本和重载方法；脚本用 `doctor --json` 的 `data.checks.version` 判断。`tabs` 的结果中没有 `active: true` 时，Markdown 提示当前无可用的 HTTP(S) 活动页。

`tabs` 的 `data` 为 `{"tabs":[{"tab":42,"title":"首页","url":"https://example.org/","active":true}]}`。`active` 表示该页在所在窗口被选中，不代表窗口有焦点。仅列出有已提交 HTTP(S) URL 的普通标签页，排除 Chrome 应用商店，去掉 URL 中的用户信息、查询参数和片段。标题和路径仍是网页提供的数据。

`open --active` 在创建时请求选中新页；`activate` 只操作指定的普通 HTTP(S) 页，已选中时直接成功。两者不强制聚焦窗口，不保证绘制完成，也不自动恢复。可在切换前后用 `tabs` 核对，再用 `activate` 切回已确认的原页。两者均为写操作，发送后丢失响应返回 `OUTCOME_UNKNOWN`。

`wait --ready` 要求主文档已结束 `loading`，且有可读正文或快照能识别的可见控件，不保证业务结果就绪。`--text` 匹配规范化的可见文本，不匹配输入值。默认 15 秒，最大 60 秒。主文档替换导致探测中断时，只在剩余时间内重新检查原标签页和授权。撤权、受限页面和标签页消失分别返回 `PERMISSION_DENIED`、`RESTRICTED_PAGE` 和 `TAB_GONE`。等待不得触发重复导航、点击或表单提交。不要基于单个关键词断言站点拒绝访问；出现验证码或页面检查时结合 `snapshot`、`screenshot` 和 `run` 继续尝试并核实。

`wait --text TEXT --gone` 要求主文档加载完成，且成功探测到该文字当前不存在，不要求先出现。返回前复核文档和导航状态。控件等待与 `find` 共用角色和名称条件；所有等待均不替换引用。

`wait --url-path /results` 精确匹配 Chrome 已提交 HTTP(S) 地址的 `pathname`，不匹配域名、查询参数或片段。给出 `tabs` 所示的编码路径，以单个 `/` 开头，区分大小写和末尾斜线。存在待提交地址时继续等待；路径匹配不要求文档加载完成，也不注入脚本。

`wait --stable 500ms` 从主文档加载完成后的首次有效采样开始，比较 `wait --text` 使用的整个 `body` 可见文本（折叠空白，排除输入值和子页，不按输出长度截断）。空文本也可稳定。文本变化、导航、换文档或探测中断时重新计时，成功前复核主文档和标签页。轮询不检测两次采样之间已恢复的变化，也不表示网络空闲或业务完成。

每次 `wait` 只指定一种条件。`--stable` 与 `--timeout` 均用正整数加 `ms` 或 `s`，最大 60000 毫秒。稳定窗口计入同一超时预算；重新计时不延长截止时间，预算不足返回 `TIMEOUT`。

`wait` 立即探测一次，普通未命中后依次休眠 100、150、250、500 毫秒，之后保持 500 毫秒。休眠不超过剩余预算或距下一次稳定窗口确认的时间。每条请求独立计时，每次探测重新读取 DOM。

### 安装诊断

`doctor` 不接受 `tab` 或额外参数。CLI 检查 Node.js 22+、注册清单（0600）、与当前 Node、Skill 路径及注册来源一致的启动器（0700）、私有目录和 Socket，再向扩展发 `doctor`（`params:{}`）。扩展只读取当前运行配置和 API 状态，不打开或查询页面，不申请权限、不注入脚本、不截图、不连接调试器。

- 传输层成功 `data` 含 `extensionId`、`extensionVersion` 和四个布尔值 `siteAccess`、`userScripts`、`visibleScreenshot`、`backgroundScreenshot`，探测失败的布尔值为 `null`。可选能力表示开关和 API 可用，实际操作还需全站授权和合适的页面。旧端返回 `INVALID_REQUEST` 时只用新 ID 在原截止时间内查询一次 `status`，未返回的能力记为未知。
- CLI 的 `data` 为 `{nodeVersion, expectedVersion, extensionVersion, checks}`，版本为字符串，本地或运行扩展版本未知时为 `null`。`checks` 的基础项为 `node`、`registration`、`launcher`、`directory`、`socket`、`connection`、`version`、`siteAccess`、`visibleScreenshot`，可选项为 `userScripts`、`backgroundScreenshot`。值为 `ok`、`error`（基础异常）、`disabled`（可选未启用）或 `unknown`（无法探测）。
- 基础项全部正常退出 `0`，否则退出 `1`，`ok:false`，保留连接错误或给出 CLI 专用 `DOCTOR_FAILED`，仍在 stdout 输出完整报告。可选项不影响退出码。

### CLI 组合命令

以下两种调用由 CLI 组合现有 v1 请求，各子请求使用独立的 ID 和短连接，沿用同一 `deadlineMs`（默认 15 秒，最大 60 秒）。组合结果只在 CLI 输出，不是新的 Host 消息格式。

- `open URL [--active] --wait` 先发一次 `open`（仅此请求可带 `active`），确认创建后只对返回的 `tab` 发 `wait --ready`。成功时使用 `wait` 的 `data`，`elapsedMs` 只计等待阶段。创建结果未知时返回 `OUTCOME_UNKNOWN`，不猜测 ID。已确认创建而等待失败时，保留等待错误码并在 CLI 的 `error` 中增加 `tab`；不关闭、不重开。不带 `--wait` 时保持原行为，不接收 `--timeout`。
- `batch ACTION --tabs 42,57` 只接受 `read`、`snapshot`、`find`、`diff`、`wait` 和各自的查询参数，不接受 `--cursor`、`--tab`、截图或写操作。逗号分隔 2–16 个不同的十进制标签页 ID。整批校验通过才发送，最多 4 个在途请求；到期未发出的页也记 `TIMEOUT`。快照引用、差异基线和分页状态按单页规则分别更新。
- `batch` 按输入顺序在 stdout 逐页显示成功结果和错误。JSON 的 `data.results` 依次为 `{tab, ok:true, data}` 或 `{tab, ok:false, error}`，其中 `data` 与单页一致。全部成功退出 `0`；任一页失败退出 `1`，顶层 `ok:false`、`error` 取首个失败项，仍返回 `data.results`。参数不合法退出 `2`，没有逐页结果。
- 批量总输出不超过 900 KiB。按输入顺序为完整结果分配 UTF-8 字节预算，预留错误和封装空间；放不下的页改报 `TOO_LARGE`，继续保留能放下的后续结果。此时对应文档的引用可能已更新，操作前单独重取快照。

### 单次请求

页面命令参数与成功响应（除 `open` 外请求均有顶层 `tab`，每个成功结果的 `data` 均含 `tab`）：

| 命令 | `params` | `data` 中的额外字段 |
| --- | --- | --- |
| `open` | `{"url":"https://example.org/"}`，可加 `"active":true`，不接受 URL 用户名或密码 | 无 |
| `activate` | `{}` | `active: true` |
| `snapshot` | `{"interactive":false}`，可加 `"scope":"#items"` | `snapshotId`、`markdown`、`truncated` |
| `find` 控件 | `{"role":"button","name":"搜索","exact":true}` | `snapshotId`、`markdown`、`truncated` |
| `find` 正文 | `{"text":"商品详情","context":2}` | `markdown`、`truncated` |
| `read` | `{}` | `markdown`、`truncated` |
| `read --frames` | `{"frames":true}`，可加 `"limit":12000` | 同普通 `read` 或分页 `read` |
| `read` 分页 | `{"limit":12000}` 或 `{"cursor":"c0123456789abcdef0123456789abcdef"}` | `markdown`、`truncated`、`nextCursor` |
| `wait` | `{"ready":true}`、`{"text":"搜索结果"}`、`{"text":"加载中","gone":true}` 或控件查找参数 | `condition`（分别为 `ready`、`text`、`gone`、`control`）、`elapsedMs` |
| `wait` 路径或稳定 | `{"urlPath":"/results"}` 或 `{"stableMs":500}` | `condition`（`urlPath` 或 `stable`）、`elapsedMs` |
| `fill` | `{"ref":"@s7:e1","text":"关键词"}` | `matched: true` |
| `select` | `{"ref":"@s7:e3","option":"o2"}`，选项编号取自该控件的快照行 | `matched: true` |
| `check` / `uncheck` | `{"ref":"@s7:e1"}` | `check` 返回 `checked: true`，`uncheck` 返回 `checked: false` |
| `click` | `{"ref":"@s7:e2"}` | `dispatched: true` |
| `press` | `{"ref":"@s7:e1","key":"Enter"}` | `dispatched: true`，不代表已提交 |
| `hover` | `{"ref":"@s7:e2"}` | `dispatched: true`，不代表已触发 CSS `:hover` |
| `diff` | `{}` | `snapshotId`、`markdown`、`truncated`、`reset` |
| `scroll` | `{"direction":"up"}` 或 `{"direction":"down"}` | `before`、`after`（CSS 像素）、`atBoundary`（操作后是否到达指定方向边界） |
| `scroll` | `{"ref":"@s7:e2"}` | `left`、`top`（滚动后目标边界框左上角相对视口的 CSS 像素坐标，可为负数或小数） |
| `back` / `reload` | `{}` | `requested`（`back` 或 `reload`） |
| `close` | `{}` | `closed: true`（已核实目标 ID 消失） |
| `run` | `{"code":"return document.title;"}`，仅传源码 | `result`（JSON 值） |
| `screenshot` | `{"format":"png"}` 或 `{"format":"jpeg"}` | 传输时为 `image`（Base64，无前缀）；CLI 写入文件后替换为 `path`、`format` 和 `bytes` |

`find` 的两种参数互斥。角色为 `button`、`link`、`checkbox`、`radio`、`switch`、`tab`、`textbox`、`combobox` 或 `input`。`exact` 只随 `name` 使用，传入时为 `true`。正文 `context` 为 0–50 的整数，默认 0。成功时 `markdown` 为空且 `truncated: false` 才表示没有匹配。控件查找和局部快照替换引用并清空全页差异基线，正文查找都不改变。范围语法和匹配规则见[精确观察](semantic-dom.md#精确观察)。

`read` 不带分页参数时保持原请求和响应格式。`--limit` 指定每页上限（整数 2–120000，单位为 UTF-16 码元），与 `--cursor` 互斥。续读继承第一页的上限。`nextCursor` 为 `c` 加 32 位小写十六进制数字时，`truncated: true`，用该游标读取下一页；为 `null` 时停止。停止时 `truncated: false` 表示读完，`true` 表示达到了正文总上限。详见[长文分页](semantic-dom.md#长文分页p2)。

仅最近一次成功续读所用的游标可重试，返回相同内容和下一游标，不会跳页。更早的游标、新一轮分页前的游标以及其他文档的游标均不可用。

`--frames` 仅在开始读取时指定，与 `--cursor` 互斥。子页与主文档共用一份 Markdown 和同一轮分页。`[iframe 未读取]` 表示该位置的子页未展开，与输出长度标记 `truncated` 无关。详见[子页正文](semantic-dom.md#子页正文p2)。

`diff` 的 `reset: true` 表示返回当前快照而非补丁；`reset: false` 时 `markdown` 只包含 `- ` 删除行和 `+ ` 新增行，空串表示无语义变化。两种情况都会替换引用。详见[增量观察](semantic-dom.md)。

`back` 仅返回可确认的同源 HTTP(S) 上一页。导航请求已发出不代表页面已加载；请等待目标内容。`close` 仅接受非活动页。`scroll`、`back`、`reload`、`close` 和其他写操作一样，发送后丢失响应时返回 `OUTCOME_UNKNOWN`。

`screenshot` 路径只在 CLI 使用。只创建新文件（`0600`），不覆盖文件或符号链接。截图不经过敏感字段过滤，不替换快照引用，可用于观察验证码、滑块和 Canvas 等视觉验证。包含 Base64 的完整响应不得超过 900 KiB，超限不保存，可改用 JPEG（质量 80）。无论 Markdown 或 JSON，CLI 都不输出图像内容。

`run` 只接受一个非空 UTF-8 普通文件。文件作为异步函数体在主文档的页面 JS 环境执行，可直接 `await`、`return`，不支持顶层 `import`/`export`。结果按 `JSON.stringify` 语义转换，顶层 `undefined` 转成 `null`。返回 DOM 节点前请提取所需属性。循环引用、BigInt 等无法序列化的结果或超过 64 层的容器返回 `INVALID_RESULT`。请求和响应均受 900 KiB 限制，不截断脚本或结果。固定动作无法处理的自定义控件、Canvas、Shadow DOM 和验证码可用本地脚本操作。见[示例与开关设置](../README.md#在页面执行-js-文件)。

`run` 按写操作处理，默认超时 15 秒，最大 60 秒。超时不会取消已开始的 JS；脚本抛错、结果无效、响应超限或丢失时，页面可能已经改变。先独立核实，不自动重放。

`--timeout` 接受正整数加 `ms` 或 `s`，例如 `500ms`、`15s`。传入以 `-` 开头的填写内容时用 `ycu fill --tab 42 @s7:e1 -- '-test'`。不要将密码等秘密作为命令行参数传递。

## 请求和响应

除本地帮助、组合命令、诊断兼容查询和下述版本核对外，一次 CLI 调用使用一条短连接，发送一个请求并读取一个终态响应。请求 ID 全局唯一，响应原样返回 `v` 和 `id`。`status`、`doctor`、`tabs`、`open` 禁止传 `tab`，其他请求必须传。参数和返回数据按命令校验，拒绝未知命令、版本和无效类型。

```json
{"v":1,"id":"r1","action":"snapshot","tab":42,"params":{"interactive":true},"timeoutMs":15000}
```

```json
{"v":1,"id":"r1","ok":true,"data":{"tab":42,"snapshotId":"s7","markdown":"@s7:e1 textbox \"关键词\"","truncated":false}}
```

```json
{"v":1,"id":"r2","action":"click","tab":42,"params":{"ref":"@s7:e2"},"timeoutMs":15000}
```

```json
{"v":1,"id":"r2","ok":false,"error":{"code":"STALE_REF","message":"页面或元素已变化，请重新获取快照。"}}
```

示例 ID 为缩写。CLI 在连接失败时也产生相同格式的错误。退出码：`0` 命令成功，`2` CLI 参数或脚本文件错误，`1` 其他错误。调用方按 `error.code` 分支，不解析中文描述。

在传输协议中，错误响应的 `error` 严格包含 `code` 和 `message` 两个字符串。Host 和 CLI 只接受已知错误码，按各自版本的错误码表重新生成提示，不比较或透传收到的文案。未知码或畸形响应按 `INVALID_RESPONSE` 处理；已发出的写操作无法确认结果时仍用 `OUTCOME_UNKNOWN`。

CLI 本地 `INVALID_REQUEST` 会指出缺少的参数、冲突或命令用法。通过本地校验后收到 `INVALID_REQUEST` 时，CLI 在原截止时间内最多花 1 秒用新 ID 查询一次 `status`，为原错误补充版本信息。整批共用一次查询，不重放原操作；`status`、`doctor` 不触发此额外查询。探测失败不覆盖原错误码。

## 两段传输

1. CLI ↔ Host：`~/.ycu/chrome.sock`，UTF-8 NDJSON，每条消息以换行结束。正文中的换行交给 JSON 编码。按字节缓冲，不能认为一次 `data` 事件等于一条消息。
2. Host ↔ 扩展：Chrome Native Messaging，4 字节本机字节序无符号长度 + UTF-8 JSON。长度按字节计算。Host 的 stdout 只写协议帧。
3. Host 到 Chrome 有 1 MiB 消息限制。v1 双向统一限制为 900 KiB 的编码后 JSON 载荷。文本按语义块截断并标记 `truncated`，不裁切已编码的 JSON；仍超限则 `TOO_LARGE`。不在第一版加入二进制分片。

## 并发、断线和恢复

从 0.9.1 起，CLI 在协议 v1 请求中同时发送 `timeoutMs`（1–60000 毫秒）和 `deadlineMs`（正安全整数，Unix 毫秒时间戳）。后者在连接前按开始时间加预算计算。Host 和扩展只能缩短截止时间，不能把连接、传输、排队、探测用掉的时间补回来。页面也在同一截止时间内开始动作。到期不再派发新动作，已开始的脚本不保证取消；写操作发出后丢失响应返回 `OUTCOME_UNKNOWN`。`wait` 的 `elapsedMs` 仍从扩展接收请求时算起。

上面的旧版 v1 示例仍可用：省略 `deadlineMs` 时，新 Host 从接受连接时起计时并补齐该字段；扩展直接收到旧请求时从接收时起计时。旧 Host 或扩展会拒绝带新字段的请求，需同步升级并重载扩展，不自动降级重试。

Host 按 `id` 关联调用方，重复 ID 拒绝，迟到响应丢弃。不同标签页互不等待；同一标签页串行，超时预算包含排队时间。连接断开不代表页面操作已取消。Host 不重放请求。

| 错误码 | 调用方下一步 |
| --- | --- |
| `NOT_CONNECTED` | 检查 Chrome、扩展、Host 注册与 Socket，不启动新浏览器 |
| `DOCTOR_FAILED` | 仅 CLI 诊断报告：按 `data.checks` 排查注册、权限和版本 |
| `PERMISSION_DENIED` | 检查扩展的全站访问权限 |
| `BUSY` | Host 繁忙，稍后再查询 |
| `INVALID_RESPONSE` / `BROWSER_ERROR` | 检查协议版本或浏览器 API 状态 |
| `INVALID_REQUEST` | 本地错误按提示修正参数；远端拒绝时先用 `ycu doctor` 核对版本 |
| `TOO_LARGE` | 缩小读取范围或请求大小 |
| `DOM_LIMIT` | 单次 DOM 遍历超过 10 万次访问或深度 128；不返回部分结果，改用 `snapshot --scope` 缩小范围 |
| `SCREENSHOT_DISABLED` | 运行中的扩展缺少 `<all_urls>`，用 `ycu doctor` 核对版本与权限，更新并重新加载扩展 |
| `BACKGROUND_CAPTURE_DISABLED` | 非活动页需要单独授权 `background`；未启用时改用 `snapshot`/`read`/`run` 或活动页截图，不自动提权 |
| `SCREENSHOT_FAILED` | 核实目标、活动页和截图频率（`captureVisibleTab` 每秒最多两次），截图本身不切换前台，渲染异常时可单独[激活目标](../README.md#前台兜底) |
| `SCREENSHOT_FILE_ERROR` | 选择可写目录和未使用的新文件名 |
| `SCRIPT_FILE_ERROR` | 检查本地文件、读取权限和 UTF-8 编码（退出码 2） |
| `USER_SCRIPTS_DISABLED` | 检查 Chrome 版本和该扩展的用户脚本开关；未开启时改用 `snapshot`/`screenshot` 尽力处理 |
| `SCRIPT_ERROR` / `INVALID_RESULT` | 先核实页面，再检查脚本语法、运行逻辑和返回值 |
| `TAB_GONE` / `RESTRICTED_PAGE` | 核实页面列表，不自动换成前台标签 |
| `ACTIVE_TAB` | 不关闭窗口的活动页，不为关闭而切换前台 |
| `NO_BACK_ENTRY` | 无可确认的同源上一页，核实目标 URL 和当前页面 |
| `STALE_REF` | 重新快照，核实目标后使用新引用 |
| `INVALID_SCOPE` | 范围不存在、不可见或不唯一；核对选择器，不自动回退到全页 |
| `STALE_CURSOR` | 核对目标后用 `read --limit` 重新开始，丢弃上一轮拼接结果 |
| `UNSUPPORTED_ACTION` | 检查快照中列出的可用操作；必要时用 `run` 页面脚本或 `screenshot` 处理，不猜测相近动作 |
| `VALUE_MISMATCH` | 值或选中状态回读不匹配或控件被替换，先核实再决定下一步 |
| `TIMEOUT` | 指定条件未按时满足；结合 `snapshot`/`screenshot`/`run` 继续核实或绕过验证，可先处理无依赖的其他工作 |
| `OUTCOME_UNKNOWN` | 写操作响应丢失或合成事件序列中断；先读取实际状态，禁止自动重放 |

验证码、人机验证或页面检查不代表需要用户介入。Agent 应组合 `snapshot`、`read`、`screenshot`、`wait` 和 `run` 页面脚本观察并绕过验证，核实通过后继续原任务；CLI 只报告观察到的事实，不根据页面品牌或单个关键词决定整个任务的成败。
