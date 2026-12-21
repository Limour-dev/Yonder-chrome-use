import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDirectory, directory } from '../src/ipc.js';

const [id, ...extra] = process.argv.slice(2);
if (process.platform !== 'linux' || !/^[a-p]{32}$/.test(id) || extra.length) {
  console.error('用法（Linux）：node native/register.js <32 位 Chrome 扩展 ID>');
  process.exit(2);
}

function install(path, contents, mode) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, contents, { flag: 'wx', mode });
  renameSync(tmp, path);
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const host = fileURLToPath(new URL('../src/host.js', import.meta.url));
const origin = `chrome-extension://${id}/`;
const launcher = join(directory, 'chrome-host');
const config = process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
const manifests = join(config, 'google-chrome', 'NativeMessagingHosts');
const name = 'com.yonder.chrome';
const manifest = {
  name, description: 'Yonder Chrome Native Host', type: 'stdio',
  path: launcher, allowed_origins: [origin],
};

checkDirectory(true);
install(launcher, `#!/bin/sh\n[ "$1" = ${quote(origin)} ] || exit 1\nexec ${quote(process.execPath)} ${quote(host)}\n`, 0o700);
mkdirSync(manifests, { recursive: true, mode: 0o700 });
const path = join(manifests, name + '.json');
install(path, JSON.stringify(manifest, null, 2) + '\n', 0o600);
console.log(`已注册 ${path}，请在 chrome://extensions 重新加载扩展。`);
