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
                 └─ chrome.scripting：按需注入隔离世界
                          │ chrome.tabs.sendMessage
                    Content Script → 当前文档的 DOM
```

首版：Linux、一个系统用户、一个普通 Chrome Profile、Node.js 22+、原生 JavaScript，零第三方运行时依赖。无编译步骤，不启动或安装 Chrome，不改启动参数，不拷贝 Profile。不需要 Rust、MCP、HTTP 服务、WebSocket、CDP、`chrome.debugger`、Playwright 或 WebDriver。

## 一次性设置

1. 用户在系统 Chrome 加载 `extension/`，记录扩展 ID，并一次授予 HTTP、HTTPS 全站访问权限。站点访问设置须允许所有网站；Chrome 管理策略和用户后续撤权仍有效。
2. 将 Native Host 清单注册到当前用户的 Chrome 配置目录。Linux Google Chrome 默认位置为 `~/.config/google-chrome/NativeMessagingHosts/com.yonder.chrome.json`。`name` 为 `com.yonder.chrome`，`type` 为 `stdio`，`path` 指向可执行的绝对启动路径，`allowed_origins` 仅含 `chrome-extension://<扩展ID>/`。不使用通配符。扩展 ID 或安装路径改变后需更新清单。
3. 确保 Chrome 从桌面启动时也能找到 Node。注册时解析 Node 绝对路径，不能依赖交互式 shell 的版本管理器。Host 注册与安装浏览器是两件事。首次注册后重载扩展，检查 `ycu status --json`。
4. 将 `ycu` 和 Skill 提供给本地 Agent。之后正常使用不需要点击插件。Chrome 未运行时返回 `NOT_CONNECTED`，不代为开启。

### MV3 清单（后续页面操作阶段草案）

当前 [P0 清单](../extension/manifest.json) 只申请 `nativeMessaging` 和 HTTP(S) 站点访问，禁止隐身模式。站点权限已允许读取对应标签页的标题和 URL，不额外申请 `tabs`、`scripting` 或 `storage`。

```json
{
  "manifest_version": 3,
  "name": "Yonder Chrome",
  "version": "0.1.0",
  "permissions": ["tabs", "scripting", "nativeMessaging", "storage"],
  "host_permissions": ["http://*/*", "https://*/*"],
  "background": {"service_worker": "background.js", "type": "module"}
}
```

不依赖 `activeTab`，不静态注入所有网站。`storage` 只用于 `storage.session` 中的临时元数据，例如本次浏览器会话中由工具创建的标签页 ID。没有 `cookies`、`debugger`、本地文件或隐身访问需求。全站授权本身已能读取大量登录后内容，应把扩展和该系统用户下的程序视为高信任组件。

## 生命周期与职责

| 组件 | 持有的状态 | 责任 |
| --- | --- | --- |
| CLI | 单次参数和超时 | 校验、请求、输出；不选择猜测的当前页 |
| Native Host | Socket、待响应请求 | 分帧、路由、限流和断线清理；不理解 DOM |
| Service Worker | Native Port、每页执行队列 | 目标和权限校验、标签页管理、按需注入、消息分发 |
| Content Script | 当前文档、引用、上次快照 | 读取、操作、差异；不落盘页面内容 |
| Chrome | 标签页、会话、登录信息 | 浏览器生命周期仍由用户管理 |

- 扩展安装、浏览器启动和 Worker 唤醒时走同一个幂等连接入口。扩展调用 `connectNative`，Chrome 启动 Host；不能由 CLI 直接启动一个脱离 Chrome 的 Host。
- Port 断开后清理挂起请求，采用有上限的退避重连。Worker 可被回收；不依赖其内存永久存在。Host 在 stdin 结束时退出。出现第二个 Profile 时拒绝抢占已有 Socket。
- 首次操作某页时先探测 Content Script；不存在才通过 `executeScript` 加载。按文档幂等初始化，避免重复监听。导航后重新确认文档，不能把上一页的操作转交给新页面。
- `open` 默认 `active: false`。不切换前台、不自动关闭用户标签页。后台节流、页面被冻结或站点要求前台交互时，报告实际状态，不擅自抢焦点。

## 信任边界

- `~/.ycu/` 权限 `0700`，`chrome.sock` 权限 `0600`。只接受本机同一系统用户。发现已有 Socket 先探测；不得删除活跃实例、符号链接或非本用户文件。退出只清理自己创建的 Socket。
- Native Messaging 的来源限制保护扩展到 Host 的连接，不能隔离同一用户下的不同程序。无公网入口、无网页到本机命令的桥接，不启用 `externally_connectable`。
- 网页内容是不可信数据。仅处理固定命令，不提供任意 JS、Shell、原始协议透传或 Cookie 导出。导航只接受 HTTP(S)；受保护页面返回明确错误。日志不保存正文、输入值、令牌或截图。

参考：[Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [扩展权限](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions) · [Content Scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
