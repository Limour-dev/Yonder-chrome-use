# Yonder-chrome-use
给 Yonder 提供一个专职 chrome-use 的成员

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
