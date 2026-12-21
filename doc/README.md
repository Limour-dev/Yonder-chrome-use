# Yonder Chrome · 开发设计

状态：Linux 版已实现 P0、P1 和 P2 的 CLI 命令，支持[长文分页](../README.md#分页读取长文)、[同源子页读取](../README.md#读取同源子页)、[执行 JS 文件](../README.md#在页面执行-js-文件)、[默认前台截图和可选后台截图](../README.md#截图)和[验证码与页面验证绕过](../README.md#验证码与页面验证)。正文读取暂不支持跨源子页。

目标：让本地 Yonder Agent 通过命令行读写用户正在使用的 Chrome。人看渲染后的网页，Agent 看带元素引用的 Markdown。两者操作同一份页面，不复制登录状态。

## 从一次搜索开始

用户通过微信说「帮我在站内搜索 Rust 数据库，列出前三条结果」。微信消息由 Yonder 接收；本项目只负责本机浏览器操作。

```bash
ycu status
ycu open https://example.org/search  # 示例地址；假设返回 tab=42
ycu wait --tab 42 --ready --timeout 15s
ycu snapshot --tab 42 -i
```

假设页面返回：

```text
@s7:e1 textbox "关键词" empty fill press hover
@s7:e2 button "搜索" click press hover
```

```bash
ycu fill --tab 42 @s7:e1 'Rust 数据库'
ycu click --tab 42 @s7:e2
ycu wait --tab 42 --text '搜索结果' --timeout 15s
ycu read --tab 42
```

示例中的标签页 ID、引用和结果标题均来自当次页面。以读到的结果为准，不能把「点击已发出」当成「搜索已完成」。

## 设计文档

| 文档 | 解决的问题 |
| --- | --- |
| [架构与安装边界](architecture.md) | 现有 Chrome 如何连接本地 CLI，权限与状态放在哪里？ |
| [CLI 与通信协议](protocol.md) | 命令、请求、响应、错误和并发行为如何约定？ |
| [页面语义与操作](semantic-dom.md) | DOM 如何转成 Markdown，引用如何避免误操作？ |
| [开发顺序与验收](development.md) | 第一条可用链路怎么做，怎样验证后续功能？ |
| [后续开发清单](development.md#后续开发清单) | 从 0.9.0 之后的哪一项继续开发？各项怎样才算完成？ |

## 任务连续性

- 普通浏览、检索和填写不弹逐站授权框。页面加载、浏览器自动检查或出现验证码、滑块、人机验证时仍在页面内处理：组合 `wait`、`snapshot`、`read`、`screenshot` 和 `run` 页面 JS 绕过验证并核实，不停下等待，也不要求用户操作页面。
- 一页未完成时，Agent 记录 `tab`、目标、已确认的结果和下一步，先处理其他独立页面。前一项未确认成功时，不执行依赖它的后续操作。
- 页面出现人机验证或其他验证要求时，主动用截图观察并编写本地 JS 脚本操作 DOM、Canvas、Shadow DOM、事件或页面接口，按反馈调整后重试；不因验证要求停下或把操作转给用户。验证入口确实无法在页面内完成时记录阻塞位置和已尝试手段，其余任务继续，能在最终汇报中说明的事项不逐条通知用户。
- 恢复时先检查目标标签页及当前内容，再取新快照。若操作结果未知，先核实，不重放提交。插件不接管微信、不搭建远程桌面，也不实现跨任务调度。

示例汇报：「已查完 4 个站点，以下是已确认的结果……」
