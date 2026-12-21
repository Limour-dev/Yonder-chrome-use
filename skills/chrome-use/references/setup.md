# 连接、升级和权限

以下路径相对 `SKILL.md` 所在目录。运行 `ycu doctor` 只读检查注册、启动器、连接、运行版本和权限。断连时也看本地结果。可选项「未启用」不影响基础操作，「无法探测」不表示关闭。诊断不启动 Chrome，也不自动修复配置。

## 首次连接

`NOT_CONNECTED` 时先请用户确认 Chrome 和扩展正在运行。`PERMISSION_DENIED` 时请用户核对全站授权。仅在用户要求配置时执行：

1. 提供 `realpath assets/extension` 输出的绝对路径。请用户在 `chrome://extensions` 开启开发者模式，选择「加载已解压的扩展程序」，加载该目录，确认站点访问权限并提供扩展 ID。
2. 经用户同意，将实际 ID（32 个 a–p 字母）设为 `EXTENSION_ID`，执行 `node scripts/register.js "$EXTENSION_ID"`，为当前用户注册 Native Host。
3. 请用户重新加载扩展，用 `ycu status` 核对连接、版本一致性和全站授权，再用 `ycu tabs` 确认可用页面。

## 升级

同步更新整个 Skill。Skill 或 Node 路径、扩展 ID 改变时重新注册。请用户在 `chrome://extensions` 手动重新加载扩展。未重载时即使已连接，也可能报 `INVALID_REQUEST` 或 `SCREENSHOT_DISABLED`。先用 `ycu doctor` 核对版本和权限，再对照 `ycu help` 检查参数。重载后重新列举标签页并取快照，不复用旧引用或游标。

## 可选功能

- 前台截图默认开启。仅后台截图需要 `debugger`。经用户明确同意后，执行 `node scripts/screenshot-permission.js background` 启用，或用 `off` 移除。变更后请用户重新加载扩展；升级可能恢复默认清单。
- `run` 需要 Chrome 135+。由用户在扩展详情开启「允许用户脚本」（Chrome 135–137 使用开发者模式）。其他命令不依赖此开关。
