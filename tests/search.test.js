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
test('real Chrome: background search, paged reads, diff, scrolling, history and verified close', { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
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
  const initial = await page('diff');
  assert.equal(initial.reset, true);
  assert.match(initial.markdown, /^# 站内搜索$/m);
  await assert.rejects(page('back'), /NO_BACK_ENTRY/);
  const down = await page('scroll', 'down');
  assert.ok(down.after > down.before);
  assert.equal(down.atBoundary, false);
  const bottom = await page('scroll', 'down');
  assert.equal(bottom.atBoundary, true);
  assert.equal((await page('scroll', 'down')).after, bottom.after);
  assert.ok((await page('scroll', 'up')).after < bottom.after);
  assert.equal((await page('scroll', 'up')).atBoundary, true);
  const unchanged = await page('diff');
  assert.notEqual(unchanged.snapshotId, initial.snapshotId);
  assert.equal(unchanged.reset, false);
  assert.equal(unchanged.markdown, '');
  await assert.rejects(page('click', ref(initial, '搜索')), /STALE_REF/);
  await assert.rejects(page('fill', `@${unchanged.snapshotId}:e1`, 'guess'), /STALE_REF/);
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
  assert.equal((await page('diff')).reset, true); // Previous snapshot was interactive-only.
  const full = await page('snapshot');
  await page('fill', ref(full, '关键词'), '');
  const changed = await page('diff');
  assert.equal(changed.reset, false);
  assert.equal(changed.markdown, `- @${full.snapshotId}:e1 textbox "关键词" nonempty fill\n` +
    `+ @${changed.snapshotId}:e1 textbox "关键词" empty fill`);
  await page('fill', `@${changed.snapshotId}:e1`, query);
  const reversed = await page('diff');
  assert.equal(reversed.markdown, `- @${changed.snapshotId}:e1 textbox "关键词" empty fill\n` +
    `+ @${reversed.snapshotId}:e1 textbox "关键词" nonempty fill`);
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
  // A single block larger than a legacy response. Collapse it with the same
  // snapshot reference while reading, then finish the original frozen text.
  const toggle = ref(await page('snapshot'), '切换长文');
  const prefix = (await page('read')).markdown;
  await page('click', toggle);
  assert.equal((await page('read')).truncated, true);
  const first = await page('read', '--limit', 50001);
  await assert.rejects(cli('read', '--tab', a, '--cursor', first.nextCursor), /STALE_CURSOR/);
  await page('click', toggle);
  assert.equal((await page('read')).markdown, prefix);
  const second = await page('read', '--cursor', first.nextCursor);
  assert.deepEqual(await page('read', '--cursor', first.nextCursor), second);
  const last = await page('read', '--cursor', second.nextCursor);
  assert.equal(last.nextCursor, null);
  assert.equal(last.truncated, false);
  assert.ok(first.markdown + second.markdown + last.markdown === prefix + '\n' + '测试🦊'.repeat(35000) + '末尾');
  const pending = await page('read', '--limit', 20);
  const current = await page('snapshot');
  await page('click', ref(current, '下一页')).catch(error => assert.match(error.message, /OUTCOME_UNKNOWN/));
  await page('wait', '--text', '第二页');
  await assert.rejects(page('read', '--cursor', pending.nextCursor), /STALE_CURSOR/);
  await assert.rejects(page('click', ref(current, '搜索')), /STALE_REF/);
  assert.equal((await page('diff')).reset, true);
  assert.equal((await page('back')).requested, 'back');
  await page('wait', '--text', '站内搜索');
  await assert.rejects(page('click', ref(current, '搜索')), /STALE_REF/);
  const restored = await page('diff');
  assert.equal(restored.reset, true);
  assert.equal((await page('reload')).requested, 'reload');
  await page('wait', '--text', '重新载入完成');
  assert.equal((await page('diff')).reset, true);
  const after = (await cli('tabs')).tabs.filter(t => t.tab === a || t.tab === b);
  assert.equal(after.length, 2);
  assert.ok(after.every(t => !t.active));
  for (const id of [a, b]) {
    assert.equal((await cli('close', '--tab', id)).closed, true);
    await assert.rejects(cli('read', '--tab', id), /TAB_GONE/);
  }
  assert.deepEqual(await active(), before);
});
