import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// Chrome does not support debugger in optional_permissions. Only edit the
// installed skill's manifest on explicit request; Chrome applies it on reload.
const [mode, ...extra] = process.argv.slice(2);
if (!['background', 'off'].includes(mode) || extra.length) {
  console.error('用法：node scripts/screenshot-permission.js background|off');
  process.exit(2);
}
const path = new URL('../assets/extension/manifest.json', import.meta.url);
const manifest = JSON.parse(readFileSync(path, 'utf8'));
const before = JSON.stringify(manifest);
manifest.permissions = manifest.permissions.filter(p => p !== 'debugger');
if (mode === 'background') manifest.permissions.push('debugger');
if (JSON.stringify(manifest) !== before) {
  const temp = new URL(`manifest.${process.pid}.tmp`, path);
  writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  renameSync(temp, path);
}
console.log(`后台截图：${mode === 'background' ? '开启' : '关闭'}。请在 chrome://extensions 重新加载扩展使配置生效。`);
