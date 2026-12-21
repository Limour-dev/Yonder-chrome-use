import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { checkDirectory, checkSocket, socketPath } from '../src/ipc.js';

const exec = promisify(execFile);
async function cli(...args) {
  const { stdout, stderr } = await exec(process.execPath, ['src/cli.js', '--json', ...args.map(String)])
    .catch(error => { if (error.code === 1) return error; throw error; });
  assert.equal(stderr, '');
  assert.doesNotMatch(stdout, /never-print-|隐藏按钮|不可见文字/);
  const result = JSON.parse(stdout);
  if (!result.ok) throw new Error(result.error.code);
  return result.data;
}

function ref(snapshot, label) {
  const line = snapshot.markdown.split('\n').find(l => l.startsWith('@') && l.includes(`"${label}"`));
  assert.ok(line, `Missing ${label}`);
  return line.split(' ')[0];
}

// Opt-in only. Use a connected test profile; this creates two background tabs.
test('real Chrome: search, read, controlled fields and invalidation', { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
  const html = readFileSync(new URL('search.html', import.meta.url));
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const active = async () => (await cli('tabs')).tabs.filter(tab => tab.active).map(tab => tab.tab);
  const before = await active();
  const { tab: a } = await cli('open', url);
  const { tab: b } = await cli('open', url);
  const page = (action, ...args) => cli(action, '--tab', b, ...args);
  await Promise.all([a, b].map(id => cli('wait', '--tab', id, '--ready')));
  const old = await page('snapshot');
  assert.match(old.markdown, /^# 站内搜索$/m);
  assert.doesNotMatch(old.markdown, /^@s7:/m);
  const snap = await page('snapshot', '-i');
  assert.notEqual(old.snapshotId, snap.snapshotId);
  assert.doesNotMatch(snap.markdown, /站内搜索/);
  await assert.rejects(page('click', ref(old, '搜索')), /STALE_REF/);
  await assert.rejects(cli('click', '--tab', a, ref(snap, '搜索')), /STALE_REF/);
  await assert.rejects(page('fill', ref(snap, '密码'), 'xyz'), /UNSUPPORTED_ACTION/);
  await assert.rejects(page('fill', ref(snap, '回滚'), 'xyz'), /VALUE_MISMATCH/);
  await assert.rejects(page('click', ref(snap, '不可用')), /UNSUPPORTED_ACTION/);
  const waiting = assert.rejects(cli('wait', '--tab', a, '--text', '隐藏结果', '--timeout', '2s'), /TIMEOUT/);
  const query = 'Rust 数据库 🔎';
  assert.equal((await page('fill', ref(snap, '关键词'), query)).matched, true);
  assert.doesNotMatch((await page('read')).markdown, /Rust|正文以外/);
  assert.equal((await page('click', ref(snap, '搜索'))).dispatched, true);
  await page('wait', '--text', `搜索结果：${query}`);
  const result = await page('read');
  assert.ok(result.markdown.includes(query));
  assert.match(result.markdown, /提交次数 1/);
  const matches = (await page('snapshot')).markdown.match(/^@\S+ link "详情"/gm);
  assert.equal(new Set(matches).size, 2);
  await waiting;

  // Drop the client immediately after sending, then independently observe A.
  const other = await cli('snapshot', '--tab', a);
  checkDirectory();
  assert.ok(checkSocket());
  const client = createConnection(socketPath);
  const request = { v: 1, id: randomUUID(), action: 'click', tab: a,
    params: { ref: ref(other, '搜索') }, timeoutMs: 15000 };
  client.end(JSON.stringify(request) + '\n', () => client.destroy());
  await once(client, 'close');
  await cli('wait', '--tab', a, '--text', '搜索结果');
  assert.match((await cli('read', '--tab', a)).markdown, /提交次数 1/);
  for (const change of ['替换节点', '修改记录', '修改名称']) {
    const current = await page('snapshot');
    await page('click', ref(current, change));
    await assert.rejects(page('click', ref(current, '旧目标')), /STALE_REF/);
  }
  const current = await page('snapshot');
  await page('click', ref(current, '下一页')).catch(error => assert.match(error.message, /OUTCOME_UNKNOWN/));
  await page('wait', '--text', '第二页');
  await assert.rejects(page('click', ref(current, '搜索')), /STALE_REF/);
  const after = (await cli('tabs')).tabs.filter(t => t.tab === a || t.tab === b);
  assert.equal(after.length, 2);
  assert.ok(after.every(t => !t.active));
  assert.deepEqual(await active(), before);
});
