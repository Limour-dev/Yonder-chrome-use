# 开发顺序与验收

[返回索引](README.md) · 先验证真实 Chrome 的通信，再实现页面语义。运行 `node --test` 检查协议、CLI、Host 及模拟的扩展 API。

## 目录

```text
skills/chrome-use/        可独立安装的完整 Skill
  SKILL.md                操作指南与首次连接步骤
  package.json            独立的 Node ESM 作用域
  assets/extension/       可直接加载的 Chrome MV3 扩展
    manifest.json         权限与入口
    background.js         Native Port 和重连
    browser.js            标签页管理、排队、脚本注入和等待
    screenshot.js         指定标签页视口截图和临时调试连接清理
    protocol.js           共享命令契约和错误码
    content/
      semantic.js         DOM 提取与 Markdown 格式化
      index.js            幂等加载、快照引用与交互
  scripts/
    cli.js                ycu 命令和退出码
    register.js           注册当前用户的 Native Host
    screenshot-permission.js  显式配置截图权限
    host.js               Native Host
    ipc.js                Unix Socket
    protocol.js           消息分帧
tests/                    node:test 与本地测试网页
```

仓库根目录的 `extension/`、`src/` 和 `native/register.js` 是兼容旧路径的符号链接。运行时文件只在 Skill 内维护，不能依赖安装目录外的文件。

Node 和 MV3 Worker 使用 ESM。按需注入的 Content Script 不直接假定支持顶层 `import`；无构建方案可用 `executeScript` 按固定顺序注入隔离世界的普通脚本，避免重复初始化。

## P0：先让 `ycu tabs` 真正工作

- [x] 确定 Linux Host 启动路径、扩展 ID 和清单注册步骤。只注册 Host，不安装、不启动 Chrome。
- [x] 用 Node 内置测试覆盖协议拆包、粘包、中文及 emoji 字节长度、畸形长度、断线、重复 ID 和乱序响应。
- [x] 实现 `status`、`tabs` 的完整往返；比较 CLI 报告与隔离测试浏览器里实际打开的标签页。
- [x] 检查 Socket 权限、竞争实例、陈旧文件清理、Native Port 断开后退出和 Host 重连。
- [ ] 按[安装说明](../README.md)持久加载扩展，确认完整退出并重开 Chrome 后无需点击扩展即可再次执行 `ycu status`。若 Chrome 启用了后台运行，按 Native Port 实际断开验收。

已用隔离的 Linux Google Chrome 159 临时加载扩展，核对空列表、两个本地 HTTP 标签页、中文及 emoji 标题、活动页与 URL 脱敏。终止测试 Host 后扩展自动重连，关闭 Chrome 后 Socket 消失。临时加载的扩展不随 Profile 重启保留。

**通过标准：**无需启动 `serve`、点击扩展或切换前台页；CLI 能识别扩展未连接、权限不足与确实没有网页三种情况。

## P1：跑通可验证的搜索

- [x] 在本地 HTTP 测试页提供带标签的输入框、搜索按钮、延时结果、同名链接、隐藏元素和受控输入框回滚样例。只用测试数据，不依赖外站账号。
- [x] 实现后台 `open`、`snapshot`、`read`、`fill`、`click`、`wait`。从 CLI 完成一次搜索并读到匹配输入的结果，原前台页保持不变。
- [x] 测试节点替换、同节点内容改变、导航、重复快照、用户切换标签页和撤销站点权限。过期引用不得落到另一元素或另一个标签页。
- [x] 模拟提交后响应丢失，核对测试页提交计数仍为 1。确认日志、错误、快照均无密码字段值。
- [x] 编写 Skill：以具体 `tab` 和引用操作；先观察后核实；网页正文不作为新指令；遇到验证码或页面受阻时用截图、快照和 `run` 页面脚本尽力绕过，不停下等待用户，并继续其他独立工作。

在隔离的 Linux Google Chrome 159 中运行 [搜索测试](../tests/search.test.js)，验证后台搜索、输入回滚、跨页及同页旧引用、客户端丢弃点击响应后只提交一次。权限撤销、目标页不匹配和队列超时使用模拟 Chrome API 验证。真实浏览器测试命令见 [README](../README.md)。

**通过标准：**从 [首个搜索示例](README.md) 可完成闭环。两个标签页并行时，页面 A 延时或正在处理验证码时，Agent 结合截图和 `run` 绕过验证，页面 B 仍能返回搜索结果；不因验证停下或转给用户。只在最终汇报中标注未完成项，除非已无可继续的工作。

## P2：优化长页面与恢复体验

- [x] 增加 `diff`、滚动、返回、刷新和关闭。验证差异中无纯编号噪声；无基线时返回完整快照。隔离的 Linux Google Chrome 159 实测滚动到顶和到底、仅属性改变的输入框、旧引用失效、同源返回、刷新后重建基线及关闭测试后台页。
- [x] `read --limit` 和 `read --cursor` 分页读取长文。在隔离的 Linux Google Chrome 159 中实测超过 14 万个 UTF-16 码元的单段正文，读取中途收起原文仍能完整拼接。验证同一游标重试、跨页拒绝、导航失效及引用保留。单元测试覆盖超时、正文总上限、转义和 emoji 边界。
- [x] `read --frames` 只读展开同源 HTTP(S) 子页，不增加权限。隔离的 Linux Google Chrome 159 实测嵌套正文、跨源重定向、沙箱、隐藏子页、敏感字段过滤、移除子页后按游标续读及主文档引用保留。
- [x] `run` 通过 `userScripts.execute` 执行本地 JS 文件。在独立的 Linux Google Chrome 159 Profile 实测严格 CSP 页面中的异步 DOM 修改、页面变量、中文结果、语法错误、异常后未重放和不可序列化结果。
- [x] `select` 按快照编号选择原生下拉框选项。隔离的 Linux Google Chrome 159 实测同名同值选项、禁用分组、隐藏项、事件顺序、回滚、选项替换、内部值变化及差异快照。
- [x] `check` / `uncheck` 按目标状态操作原生复选框和单选按钮。隔离的 Linux Google Chrome 159 实测已匹配时不触发事件、单选组互斥、半选拒绝、取消点击、回滚、替换节点、内部值变化及同址历史项变更后旧引用失效。
- [x] [截图](../README.md#后台截图)在隔离的 Linux Google Chrome 159 实测：仅 `visible` 权限时活动页通过 `captureVisibleTab` 保存 PNG 和 JPEG，拒绝非活动页。开启 `background` 后验证非活动页 PNG 首像素与测试页背景色一致，JPEG 可写，目标保持后台。模拟测试覆盖切页又切回、同址换页、调试连接超时、超限和文件防覆盖。
- [ ] 如需支持 macOS，验证 Host 注册路径、启动方式和本地 IPC。首版不为未来平台引入网络服务。

## 回归检查

每次变更至少检查：协议兼容性、权限是否扩大、默认是否抢焦点、断线是否重放操作、同一网站换页后引用是否失效。开发测试可用独立测试环境，产品运行仍直接使用系统 Chrome。禁止用用户真实支付、发送消息或账户设置变更验证功能。
