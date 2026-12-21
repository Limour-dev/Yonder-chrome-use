import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { checkDirectory, checkSocket } from './ipc.js';
import { launcher, launcherText, manifestPath, name } from './installation.js';

const optional = ['userScripts', 'backgroundScreenshot'];
const state = value => value == null ? 'unknown' : value ? 'ok' : 'error';

// Inspect only the known installation paths. Never execute a launcher or follow
// an arbitrary path from the native messaging manifest.
function installedFile(path, mode) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== mode || stat.size > 65536) return;
  return readFileSync(path, 'utf8');
}

function registration() {
  try {
    const manifest = JSON.parse(installedFile(manifestPath, 0o600));
    const origins = manifest.allowed_origins;
    if (manifest.name === name && manifest.type === 'stdio' && manifest.path === launcher
      && Array.isArray(origins) && origins.length === 1 && typeof origins[0] === 'string'
      && /^chrome-extension:\/\/[a-p]{32}\/$/.test(origins[0])) return origins[0];
  } catch { /* Missing or invalid registration. */ }
}

function inspect(check) {
  try { return state(check()); } catch { return 'error'; }
}

function localVersion() {
  try {
    const path = new URL('../assets/extension/manifest.json', import.meta.url);
    const { version } = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof version === 'string' && /^\d+(?:\.\d+){0,3}$/.test(version)) return version;
  } catch { /* Still report the running version. */ }
  return null;
}

export function versionStatus(running) {
  const local = localVersion();
  if (!running) return '无法核对版本，请运行 ycu doctor。';
  if (!local) return `扩展 ${running}（本地版本未知，请运行 ycu doctor）`;
  if (running === local) return `扩展 ${running}（与本地版本一致）`;
  return `版本不匹配：扩展 ${running}，本地 ${local}。请同步更新整个 Skill，在 chrome://extensions 重新加载扩展后运行 ycu doctor。`;
}

export async function doctor(request, send) {
  const origin = registration();
  const directory = inspect(() => checkDirectory());
  const checks = {
    node: state(Number(process.versions.node.split('.')[0]) >= 22),
    registration: state(!!origin),
    launcher: directory !== 'ok' ? 'unknown' : inspect(() => {
      if (!lstatSync(new URL('./host.js', import.meta.url)).isFile()) return false;
      const text = installedFile(launcher, 0o700);
      return !!text && (origin ? text === launcherText(origin) : null);
    }),
    directory,
    socket: directory === 'ok' ? inspect(() => !!checkSocket()) : 'unknown',
  };
  const expectedVersion = localVersion();
  let reply = await send(request);
  // Older v1 peers know status but not doctor. Keep the original deadline.
  if (reply.error?.code === 'INVALID_REQUEST') {
    reply = await send({ ...request, id: randomUUID(), action: 'status' });
  }
  const remote = reply.data;
  if (remote?.extensionId && origin && origin !== `chrome-extension://${remote.extensionId}/`) checks.registration = 'error';
  checks.connection = state(reply.ok);
  checks.version = remote ? state(remote.extensionVersion === expectedVersion) : 'unknown';
  checks.siteAccess = state(remote?.siteAccess);
  checks.visibleScreenshot = state(remote?.visibleScreenshot);
  const ok = Object.values(checks).every(value => value === 'ok');
  for (const key of optional) checks[key] = remote?.[key] === false ? 'disabled' : state(remote?.[key]);
  const data = { nodeVersion: process.versions.node, expectedVersion, extensionVersion: remote?.extensionVersion ?? null, checks };
  const result = { v: request.v, id: request.id, ok, data };
  if (!ok) result.error = reply.error ?? { code: 'DOCTOR_FAILED', message: '请检查基础配置和扩展版本。' };
  return result;
}

export function doctorMarkdown({ data: { nodeVersion, expectedVersion, extensionVersion, checks }, error }) {
  const labels = {
    node: `Node.js ${nodeVersion}（需要 22+）`, registration: 'Native Host 注册和扩展 ID',
    launcher: '启动器和 Node / Skill 路径（0700）', directory: '~/.ycu（0700）', socket: 'chrome.sock（0600）',
    connection: '扩展连接', version: `扩展版本 ${extensionVersion ?? '未知'}（本地 ${expectedVersion ?? '未知'}）`,
    siteAccess: '全站访问', userScripts: '用户脚本', visibleScreenshot: '活动页截图', backgroundScreenshot: '后台截图',
  };
  const states = { ok: '正常', error: '异常', disabled: '未启用', unknown: '无法探测' };
  const lines = Object.entries(checks).map(([key, status]) =>
    `- ${labels[key]}${optional.includes(key) ? '（可选）' : ''}：${states[status]}`);
  if (error) lines.push('', `${error.code}: ${error.message}`);
  return lines.join('\n');
}
