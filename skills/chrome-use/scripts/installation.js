import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { directory } from './ipc.js';

export const name = 'com.yonder.chrome';
export const launcher = join(directory, 'chrome-host');
const config = process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
const chrome = process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
  : join(config, 'google-chrome');
export const manifestPath = join(chrome, 'NativeMessagingHosts', name + '.json');

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const host = fileURLToPath(new URL('./host.js', import.meta.url));
export function launcherText(origin) {
  return `#!/bin/sh\n[ "$1" = ${quote(origin)} ] || exit 1\nexec ${quote(process.execPath)} ${quote(host)}\n`;
}
