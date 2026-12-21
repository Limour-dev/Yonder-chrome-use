# Yonder-chrome-use
给 Yonder 提供一个专职 chrome-use 的成员

## 连接 Chrome（Linux）

目前提供 `ycu status` 和 `ycu tabs`。需要 Node.js 22+、系统 Google Chrome 和一个普通 Profile。无第三方依赖，不需要安装后台服务。页面读取和交互见[开发计划](doc/development.md)。

1. 在 `chrome://extensions` 开启开发者模式，选择「加载已解压的扩展程序」，加载本仓库的 `extension/`。复制扩展 ID，确认站点访问权限为「在所有网站上」。
2. 在仓库根目录运行 `node native/register.js 扩展ID`，将「扩展ID」替换为上一步复制的 32 个字母。脚本只为当前用户注册 Native Host，不启动 Chrome。
3. 在 `chrome://extensions` 重新加载扩展。回到仓库运行：

```bash
./src/cli.js status --json
./src/cli.js tabs
# 可选：在已加入 PATH 的目录中创建 ycu 命令
mkdir -p ~/.local/bin
ln -s "$PWD/src/cli.js" ~/.local/bin/ycu
```

`status` 成功表示扩展已实际响应，`data.siteAccess` 表示全站授权。`tabs` 中 `*` 表示所在窗口的活动页；加 `--json` 读取结构化结果。`NOT_CONNECTED` 表示未连接，`PERMISSION_DENIED` 表示缺少全站授权，`tabs: []` 表示当前没有可列出的网页。CLI 不会启动浏览器或切换标签页。

启动器 `~/.ycu/chrome-host` 固定 Node 和仓库的绝对路径。路径或扩展 ID 变化后重新执行步骤 2、3。卸载时先移除扩展，再删除注册脚本打印的清单文件、启动器和自行创建的命令链接。参见[权限与信任边界](doc/architecture.md)。

开发测试：运行 `node --test`。测试使用临时目录和模拟的 Chrome API，不连接日常浏览器。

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
