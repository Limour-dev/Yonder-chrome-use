import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkDirectory } from './ipc.js';
import { launcher, launcherText, manifestPath, name } from './installation.js';

const [id, ...extra] = process.argv.slice(2);
if (!['linux', 'darwin'].includes(process.platform) || !/^[a-p]{32}$/.test(id) || extra.length) {
  console.error('用法（Linux / macOS）：node scripts/register.js <32 位 Chrome 扩展 ID>');
  process.exit(2);
}

function install(path, contents, mode) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, contents, { flag: 'wx', mode });
  renameSync(tmp, path);
}

const origin = `chrome-extension://${id}/`;
const manifest = {
  name, description: 'Yonder Chrome Native Host', type: 'stdio',
  path: launcher, allowed_origins: [origin],
};

checkDirectory(true);
install(launcher, launcherText(origin), 0o700);
mkdirSync(dirname(manifestPath), { recursive: true, mode: 0o700 });
install(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 0o600);
console.log(`已注册 ${manifestPath}，请在 chrome://extensions 重新加载扩展。`);
