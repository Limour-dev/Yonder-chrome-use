# 架构与安装边界

[返回索引](README.md) · [通信协议](protocol.md)

## 运行路径

```text
用户消息 → 本地 Yonder Agent（读取 SKILL.md）
                   │ 启动短命 CLI
                ycu / Node.js
                   │ Unix Domain Socket，NDJSON
             Node.js Native Host   ← Chrome 启动，非独立系统服务
                   │ Native Messaging，stdin / stdout
             MV3 Service Worker
                 ├─ chrome.tabs：标签页与导航
                 ├─ chrome.debugger：仅显式启用的 screenshot，按 tabId 截图
                 ├─ chrome.userScripts：仅 run，按需执行一次页面脚本
                 └─ chrome.scripting：按需注入隔离世界
                          │ executeScript → documentId
                    Content Script → 当前文档的 DOM
```

首版：Linux、一个系统用户、一个普通 Chrome Profile、Node.js 22+、原生 JavaScript，零第三方运行时依赖。无编译步骤，不启动或安装 Chrome，不改启动参数，不拷贝 Profile。不需要 Rust、MCP、HTTP 服务、WebSocket、Playwright 或 WebDriver。仅可选的截图功能使用 `chrome.debugger` 调用固定的 CDP 命令，不开放调试端口。

## 一次性设置

1. 用户在系统 Chrome 加载 Skill 内的 `assets/extension/`，记录扩展 ID，并一次授予 HTTP、HTTPS 全站访问权限。站点访问设置须允许所有网站；Chrome 管理策略和用户后续撤权仍有效。
2. 将 Native Host 清单注册到当前用户的 Chrome 配置目录。Linux Google Chrome 默认位置为 `~/.config/google-chrome/NativeMessagingHosts/com.yonder.chrome.json`，macOS 使用 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.yonder.chrome.json`。`name` 为 `com.yonder.chrome`，`type` 为 `stdio`，`path` 指向可执行的绝对启动路径，`allowed_origins` 仅含 `chrome-extension://<扩展ID>/`。不使用通配符。扩展 ID 或安装路径改变后需更新清单。
3. 确保 Chrome 从桌面启动时也能找到 Node。注册时解析 Node 绝对路径，不能依赖交互式 shell 的版本管理器。Host 注册与安装浏览器是两件事。首次注册后重载扩展，检查 `ycu status`。
4. 将 `ycu` 和 Skill 提供给本地 Agent。之后正常使用不需要点击插件。Chrome 未运行时返回 `NOT_CONNECTED`，不代为开启。

### MV3 清单

默认[清单](../skills/chrome-use/assets/extension/manifest.json)只申请 `nativeMessaging`、`scripting`、`userScripts` 和 HTTP(S) 站点访问，禁止隐身模式。站点权限已允许读取对应标签页的标题和 URL，不申请 `tabs`、`storage`、`cookies` 或 `debugger`。不依赖 `activeTab`，不静态注入所有网站。全站授权本身已能读取大量登录后内容，应把扩展和该系统用户下的程序视为高信任组件。

[截图开关](../README.md#后台截图)仅修改本地安装的清单。`visible` 为无用户手势的 `captureVisibleTab` 增加 `<all_urls>`；仍只允许 HTTP(S) 目标。`background` 额外增加 `debugger`，Chrome 不支持在 `optional_permissions` 中动态申请此权限。调试权限不只限于截图，直到移除并重载。CLI 不修改权限。

## 生命周期与职责

| 组件 | 持有的状态 | 责任 |
| --- | --- | --- |
| CLI | 单次参数和超时 | 校验、请求、输出；不选择猜测的当前页 |
| Native Host | Socket、待响应请求 | 分帧、路由、限流和断线清理；不理解 DOM |
| Service Worker | Native Port、每页执行队列 | 目标和权限校验、标签页管理、按需注入、消息分发 |
| Content Script | 当前文档、引用、上次快照、分页正文和游标 | 读取、操作、差异；不落盘页面内容 |
| Chrome | 标签页、会话、登录信息 | 浏览器生命周期仍由用户管理 |

- 扩展安装、浏览器启动和 Worker 唤醒时走同一个幂等连接入口。扩展调用 `connectNative`，Chrome 启动 Host；不能由 CLI 直接启动一个脱离 Chrome 的 Host。
- Port 断开后清理挂起请求，采用有上限的退避重连。Worker 可被回收；不依赖其内存永久存在。Host 在 stdin 结束时退出。出现第二个 Profile 时拒绝抢占已有 Socket。
- 每次访问 DOM 用 `executeScript` 探测主文档，按返回的 `documentId` 在隔离世界按需加载普通脚本并派发固定动作。每次派发由 Chrome 再检查权限。`fill`、`select`、`check`、`uncheck`、`click`、`press`、`hover` 和 `scroll --ref` 要求该文档已持有对应引用；不在新文档恢复或重试。
- `screenshot` 在取帧前后检查标签页、窗口、活动状态、完整 URL 和主文档 `documentId`，发现变化即丢弃结果，不激活目标。校验与取帧不是原子操作。
  - 窗口活动页只调用 `captureVisibleTab(windowId)`，同时监听窗口切页和目标移出事件，连切走又切回也丢弃。失败不回退到调试器。
  - 非活动页仅在显式授权后按 `tabId` 临时附加调试器，只调用 `Page.captureScreenshot`。附加成功后在 `finally` 中断开，超时也清理；旧会话清理前不允许在同一页再次附加。
- `run` 复用主文档探测和每页队列，但不进入 Content Script。CLI 读取本地文件，只发送源码。Worker 检查[用户脚本开关](https://developer.chrome.com/docs/extensions/reference/api/userScripts)，用 `chrome.userScripts.execute` 绑定探测到的 `documentId`，在 `MAIN` 世界执行一次，不注册持久脚本。Node、Worker 和扩展隔离世界均不执行用户代码。`run` 脚本也用于处理自定义控件、Canvas、Shadow DOM 和验证码等固定动作无法覆盖的页面操作，并在执行后通过快照或截图核实。
- `open` 默认用 `active: false` 创建标签页，仅 `--active` 改为 `true`。`activate` 复用每页队列、权限和目标校验；已选中时直接返回，否则调用一次 `tabs.update(tab, { active: true })` 并核对返回的 ID 和活动状态。不调用 `windows.update`，不保留恢复栈。等待和截图不会自动激活页面。
- 显式 `close` 在调用 `tabs.remove` 前检查目标不是活动页，随后用未过滤的 `tabs.query` 核实 ID 已消失。检查与关闭不是原子操作。
- `reload` 只对指定 ID 调用 `tabs.reload`。Chrome 的浏览器返回动作可能跳过没有用户手势的历史记录。`back` 在目标文档内通过 Navigation API 确认同源 HTTP(S) 上一项，才调用 `history.back()`，不读取跨站历史、不增加权限。

## 信任边界

- `~/.ycu/` 权限 `0700`，`chrome.sock` 权限 `0600`。只接受本机同一系统用户。发现已有 Socket 先探测；不得删除活跃实例、符号链接或非本用户文件。退出只清理自己创建的 Socket。
- Socket 路径按 UTF-8 字节计，Linux 最长 107 字节，macOS 最长 103 字节。启动时串行探测和发布：Linux 仍用抽象 Unix Socket 锁，macOS 用 Darwin `O_EXLOCK` 非阻塞锁定 `~/.ycu/startup.lock`（0600）。锁随描述符关闭或进程退出释放，macOS 保留空锁文件，不以文件存在判断连接状态。
- Native Messaging 的来源限制保护扩展到 Host 的连接，不能隔离同一用户下的不同程序。无公网入口、无网页到本机命令的桥接，不启用 `externally_connectable`。
- 网页内容和脚本结果均为不可信数据。除显式 `run` 外只处理固定动作，不提供 Shell 或原始协议透传。`run` 与网站共享 JS 环境，可访问页面可见的登录数据并发起操作，不经过快照的敏感字段过滤。只使用可信本地脚本，不拼接网页提供的代码；处理验证码的脚本也由 Agent 按用户授权在本地编写。Worker 仅将解析后的 JSON 放入 `data.result`，不转发页面提供的协议字段或异常文本。
- 目标只接受 HTTP(S)；受保护页面返回明确错误。日志不保存源码、正文、输入值、令牌或截图。

参考：[Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [扩展权限](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions) · [Content Scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
