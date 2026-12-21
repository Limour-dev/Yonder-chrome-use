import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { inflateSync } from 'node:zlib';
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

async function serve(t, handler) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/`;
}

test('real Chrome: doctor checks the running extension and keeps tabs unchanged',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async () => {
    const before = await cli('tabs');
    const status = await cli('status');
    const { checks, extensionVersion } = await cli('doctor');
    assert.equal(extensionVersion, status.extensionVersion);
    assert.equal(checks.siteAccess, 'ok');
    if (process.env.YCU_TEST_RUN === '1') assert.equal(checks.userScripts, 'ok');
    if (process.env.YCU_TEST_SCREENSHOT === '1') assert.equal(checks.backgroundScreenshot, 'ok');
    assert.deepEqual(await cli('tabs'), before);
  });

test('real Chrome: foreground open, activate a visibility-gated page and restore the original tab',
  { skip: process.env.YCU_TEST_CHROME !== '1' || process.env.YCU_TEST_ACTIVE !== '1' }, async t => {
    const active = async () => (await cli('tabs')).tabs.filter(p => p.active).map(p => p.tab);
    const before = await active();
    assert.equal(before.length, 1, 'Use a single test window with an active HTTP(S) page');
    const origin = await serve(t, (_, res) => res.end(`<main>等待显示</main><script>
      function render() {
        if (!document.hidden) requestAnimationFrame(() => document.querySelector('main').textContent = '已绘制');
      }
      document.addEventListener('visibilitychange', render);
      render();
    </script>`));
    const { tab } = await cli('open', origin, '--wait');
    const created = [tab];
    try {
      assert.deepEqual(await active(), before);
      assert.match((await cli('read', '--tab', tab)).markdown, /等待显示/);
      const opened = await cli('open', origin, '--active', '--wait');
      created.push(opened.tab);
      assert.deepEqual(await active(), [opened.tab]);
      await cli('wait', '--tab', opened.tab, '--text', '已绘制');
      assert.deepEqual(await cli('activate', '--tab', tab), { tab, active: true });
      await cli('wait', '--tab', tab, '--text', '已绘制');
      assert.deepEqual(await active(), [tab]);
    } finally {
      const [selected] = await active();
      if (created.includes(selected)) await cli('activate', '--tab', before[0]);
      await Promise.all(created.map(id => cli('close', '--tab', id)));
    }
    assert.deepEqual(await active(), before);
  });

test('real Chrome: open --wait keeps the background tab on timeout; batch isolates readiness and references',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => {
      if (req.url === '/') return res.writeHead(302, { Location: '/ready' }).end();
      res.end(req.url === '/ready' ? '<button>目标</button>' : '<body></body>');
    });
    const opened = await cli('open', origin, '--wait');
    const tabs = [opened.tab];
    try {
      assert.equal(opened.condition, 'ready');
      async function timeout(...args) {
        const error = await exec(process.execPath, ['src/cli.js', '--json', ...args, '--timeout', '700ms']).catch(e => e);
        assert.equal(error.code, 1);
        const result = JSON.parse(error.stdout);
        assert.equal(result.error.code, 'TIMEOUT');
        return result;
      }
      tabs.push((await timeout('open', origin + 'blank', '--wait')).error.tab);
      const pages = (await cli('tabs')).tabs.filter(p => p.url.startsWith(origin));
      assert.equal(pages.length, 2);
      assert.ok(pages.every(p => !p.active && tabs.includes(p.tab)));
      const ids = tabs.join(',');
      const { results } = await cli('batch', 'snapshot', '-i', '--tabs', ids);
      assert.deepEqual(results.map(r => r.tab), tabs);
      const button = ref(results[0].data, '目标');
      const waited = await timeout('batch', 'wait', '--tabs', ids, '--ready');
      assert.equal(waited.data.results[0].data.condition, 'ready');
      assert.equal(waited.data.results[1].error.code, 'TIMEOUT');
      await assert.rejects(cli('click', '--tab', tabs[1], button), /STALE_REF/);
      assert.ok((await cli('click', '--tab', tabs[0], button)).dispatched);
    } finally {
      await Promise.all(tabs.map(tab => cli('close', '--tab', tab)));
    }
  });

test('real Chrome: DOM limits stop incomplete queries and preserve scoped references for live checks',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`<!doctype html>
      <section id="items"><button onclick="this.textContent='已确认'">确认</button></section>
      ${'<div>'.repeat(150)}末尾${'</div>'.repeat(150)}`));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--role', 'button', '--name', '确认');
      const scoped = () => page('snapshot', '--scope', '#items');
      const button = ref(await scoped(), '确认');
      await assert.rejects(page('snapshot'), /DOM_LIMIT/);
      await assert.rejects(page('find', '--text', '末尾'), /DOM_LIMIT/);
      await assert.rejects(page('wait', '--text', '末尾', '--gone'), /DOM_LIMIT/);
      await assert.rejects(page('wait', '--stable', '100ms'), /DOM_LIMIT/);
      assert.ok((await page('click', button)).dispatched);
      await assert.rejects(page('click', button), /STALE_REF/);
      ref(await scoped(), '已确认');
    } finally {
      await page('close');
    }
  });

test('real Chrome: press targets the refreshed reference without focusing or submitting the form',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`<!doctype html>
      <form onsubmit="log.textContent+='提交';return false">
        <input type="search" aria-label="关键词"><input type="password" aria-label="密码" value="never-print-password">
        <button disabled>禁用</button>
      </form><p id="log"></p>
      <script>
        for (const type of ['keydown', 'keyup']) document.addEventListener(type, e => {
          if (e.target.type === 'search' && !e.isTrusted && e.key === e.code && e.cancelable
              && document.activeElement !== e.target) log.textContent += type + ':' + e.key + ' ';
        });
      </script>`));
    const { tab } = await cli('open', origin, '--wait');
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      const first = await page('snapshot', '-i');
      const input = ref(first, '关键词');
      await assert.rejects(page('press', ref(first, '密码'), 'Enter'), /UNSUPPORTED_ACTION/);
      await assert.rejects(page('press', ref(first, '禁用'), 'Enter'), /UNSUPPORTED_ACTION/);
      await page('fill', input, 'never-print-input');
      await assert.rejects(page('press', input, 'Enter'), /STALE_REF/);
      const fresh = await page('find', '--name', '关键词');
      assert.match(fresh.markdown, /nonempty fill press hover/);
      const keys = ['ArrowDown', 'ArrowUp', 'Escape', 'Enter'];
      for (const key of keys) {
        assert.deepEqual(await page('press', ref(fresh, '关键词'), key), { tab, dispatched: true });
      }
      const log = (await page('read')).markdown;
      assert.ok(log.endsWith(keys.map(key => `keydown:${key} keyup:${key}`).join(' ')), log);
      assert.doesNotMatch(log, /提交/);
      assert.equal((await cli('tabs')).tabs.find(p => p.tab === tab).active, false);
    } finally {
      await page('close');
    }
  });

test('real Chrome: targeted scrolling uses nested scrollports and ignores stale targets',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`<!doctype html>
      <style>body { margin:0 } #box { overflow:auto; height:120px; scroll-behavior:smooth }
        button { display:block; width:80px; height:30px }</style>
      <div id="box"><button onclick="target.replaceWith(target.cloneNode(true))">替换</button>
        <div style="height:800px"></div><button id="target" disabled>底部</button></div>
      <section><button onclick="report.textContent='位置'+box.scrollTop">检查</button><p id="report"></p></section>
      <div style="height:200vh"></div><button>页尾</button>`));
    const { tab } = await cli('open', origin, '--wait');
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    const scroll = (snap, label) => page('scroll', '--ref', ref(snap, label));
    try {
      const first = await page('snapshot');
      await page('click', ref(first, '替换'));
      await assert.rejects(scroll(first, '底部'), /STALE_REF/);
      await page('click', ref(first, '检查'));
      assert.match((await page('read')).markdown, /位置0/);
      const snap = await page('snapshot');
      const bottom = await scroll(snap, '底部');
      assert.deepEqual(bottom, { tab, top: 90, left: 0 });
      assert.deepEqual(await scroll(snap, '底部'), bottom);
      const end = await scroll(snap, '页尾');
      assert.ok(end.top > 120);
      assert.ok((await page('scroll', 'up')).before > 0);
    } finally {
      await page('close');
    }
  });

test('real Chrome: hover dispatches untrusted events and stops on synchronous replacement',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`<!doctype html>
      <section><button id="menu" onmouseenter="panel.hidden=false">菜单</button></section>
      <section><button id="swap" onpointerover="this.replaceWith(this.cloneNode(true))">换节点</button></section>
      <button disabled>禁用</button><p hidden id="panel">菜单内容</p><p id="log"></p>
      <script>
        for (const node of [menu, swap]) for (const type of ['pointerover', 'pointerenter', 'mouseover',
          'mouseenter', 'pointermove', 'mousemove', 'click']) node.addEventListener(type, e => {
          if (!e.isTrusted && e.clientX > 0 && (!type.startsWith('pointer') || e.pointerType === 'mouse'))
            log.textContent += type + ' ';
        });
        document.addEventListener('mouseover', e => { if (e.target.id === 'swap') log.textContent += '误派发'; });
      </script>`));
    const { tab } = await cli('open', origin, '--wait');
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      const snap = await page('snapshot');
      await assert.rejects(page('hover', ref(snap, '禁用')), /UNSUPPORTED_ACTION/);
      assert.deepEqual(await page('hover', ref(snap, '菜单')), { tab, dispatched: true });
      await page('wait', '--text', '菜单内容');
      const replaced = ref(snap, '换节点');
      await assert.rejects(page('hover', replaced), /OUTCOME_UNKNOWN/);
      await assert.rejects(page('hover', replaced), /STALE_REF/);
      assert.match((await page('read')).markdown, /pointerover pointerenter mouseover mouseenter pointermove mousemove pointerover$/);
    } finally {
      await page('close');
    }
  });

test('real Chrome: an oversized match is truncated without leaving a guessable live reference',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`
      <button>首项</button><button aria-label="${'x'.repeat(120000)}">末项</button>`));
    const { tab } = await cli('open', origin);
    try {
      await cli('wait', '--tab', tab, '--ready');
      const found = await cli('find', '--tab', tab, '--role', 'button');
      assert.equal(found.truncated, true);
      assert.equal(found.markdown, `@${found.snapshotId}:e1 button "首项" click press hover`);
      await assert.rejects(cli('click', '--tab', tab, `@${found.snapshotId}:e2`), /STALE_REF/);
      assert.ok((await cli('click', '--tab', tab, ref(found, '首项'))).dispatched);
    } finally {
      await cli('close', '--tab', tab);
    }
  });

test('real Chrome: find and scope limit references; text searches and waits preserve them',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`<!doctype html>
      <nav><a href="#">搜索</a>外部</nav>
      <main><p>前一</p><p>前二</p><h2>商品详情</h2><p>@s1:e1</p><p>商品详情二</p><p>后一</p><p>后二</p>
        <section id="items" class="card">区域正文
          <button onclick="document.querySelector('#status').textContent='完成'">搜索</button>
          <input type="submit" value="搜索 更多"><input value="never-print-value">
          <button onclick="this.parentElement.removeAttribute('id')">改范围</button>
        </section>
        <section class="card"><button disabled>搜索</button></section>
        <div hidden id="hidden"><button>隐藏按钮</button></div><p id="status">加载中</p>
      </main>`));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--ready');
      const full = await page('snapshot');
      const hits = await page('find', '--text', '商品详情', '--context', 2);
      assert.equal(hits.markdown, '前一\n前二\n## 商品详情\n\\@s1:e1\n商品详情二\n后一\n后二');
      assert.equal((await page('find', '--text', '外部')).markdown, '');
      assert.equal((await page('find', '--text', 'never-print')).markdown, '');
      assert.equal((await page('diff')).reset, false);
      const broad = await page('find', '--name', '搜索');
      assert.equal(broad.markdown.split('\n').length, 4);
      assert.match(broad.markdown, /link/);
      assert.match(broad.markdown, /搜索 更多/);
      const buttons = await page('find', '--role', 'button');
      assert.equal(buttons.markdown.split('\n').length, 4);
      const exact = await page('find', '--role', 'button', '--name', ' 搜索 ', '--exact');
      assert.equal(exact.markdown.split('\n').length, 2);
      assert.match(exact.markdown, /disabled/);
      await assert.rejects(page('click', ref(buttons, '搜索')), /STALE_REF/);
      await assert.rejects(page('click', `@${exact.snapshotId}:e3`), /STALE_REF/);
      await assert.rejects(page('wait', '--text', '加载中', '--gone', '--timeout', '400ms'), /TIMEOUT/);
      assert.equal((await page('wait', '--role', 'button', '--name', '搜索 更多', '--exact')).condition, 'control');
      await page('find', '--text', '加载中');
      await page('click', ref(exact, '搜索'));
      assert.equal((await page('wait', '--text', '加载中', '--gone')).condition, 'gone');
      assert.equal((await page('diff')).reset, true);
      const local = await page('snapshot', '--scope', '#items');
      assert.match(local.markdown, /区域正文/);
      assert.doesNotMatch(local.markdown, /外部|商品详情|disabled/);
      await assert.rejects(page('click', ref(full, '搜索')), /STALE_REF/);
      assert.equal((await page('diff')).reset, true);
      const scoped = await page('snapshot', '-i', '--scope', '#items');
      assert.doesNotMatch(scoped.markdown, /区域正文/);
      for (const scope of ['#missing', '.card', '#hidden']) {
        await assert.rejects(page('snapshot', '--scope', scope), /INVALID_SCOPE/);
      }
      await page('click', ref(scoped, '改范围'));
      await assert.rejects(page('click', ref(scoped, '搜索')), /STALE_REF/);
      const last = await page('find', '--role', 'link');
      const none = await page('find', '--name', '不存在');
      assert.equal(none.markdown, '');
      assert.equal(none.truncated, false);
      await assert.rejects(page('click', ref(last, '搜索')), /STALE_REF/);
      assert.equal((await cli('tabs')).tabs.find(item => item.tab === tab).active, false);
    } finally {
      await page('close');
    }
  });

test('real Chrome: wait for a committed path and stable text without replacing references or the diff baseline',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => {
      if (req.url === '/') return res.writeHead(302, { Location: '/results?q=never-print-query#/other' }).end();
      res.end(`<title>路径测试</title><main>结果 <button>查看</button><input value="never-print-value"></main>`);
    });
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      assert.equal((await page('wait', '--url-path', '/results')).condition, 'urlPath');
      await assert.rejects(page('wait', '--url-path', '/other', '--timeout', '400ms'), /TIMEOUT/);
      const snapshot = await page('snapshot');
      await assert.rejects(page('wait', '--stable', '1s', '--timeout', '400ms'), /TIMEOUT/);
      const result = await page('wait', '--stable', '500ms');
      assert.equal(result.condition, 'stable');
      assert.ok(result.elapsedMs >= 500);
      assert.ok((await page('click', ref(snapshot, '查看'))).dispatched);
      assert.equal((await page('diff')).reset, false);
      assert.equal((await cli('tabs')).tabs.find(item => item.tab === tab).active, false);
    } finally {
      await page('close');
    }
  });

test('real Chrome: wait follows redirects to a form, ignores hidden controls and never matches values',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => {
      if (req.url === '/form') return res.end(`
        <form><input type="search" value="never-print-search"><input type="submit" value="提交"></form>`);
      if (req.url === '/hidden') return res.end(`
        <input type="hidden"><div hidden><input></div><button style="opacity:0">隐藏按钮</button>`);
      if (req.url === '/blank') return res.end('<body></body>');
      const next = req.url === '/' ? '/redirect' : '/form';
      res.end(`<script>setTimeout(() => location.replace('${next}'), 150)</script>`);
    });
    const { tab } = await cli('open', origin);
    assert.equal((await cli('wait', '--tab', tab, '--ready')).condition, 'ready');
    const snapshot = await cli('snapshot', '--tab', tab, '-i');
    assert.match(snapshot.markdown, /textbox/);
    await assert.rejects(cli('wait', '--tab', tab, '--text', 'never-print-search', '--timeout', '500ms'), /TIMEOUT/);
    await cli('close', '--tab', tab);
    for (const path of ['blank', 'hidden']) {
      const { tab } = await cli('open', origin + path);
      await assert.rejects(cli('wait', '--tab', tab, '--ready', '--timeout', '700ms'), /TIMEOUT/);
      await cli('close', '--tab', tab);
    }
  });

test('real Chrome: screenshot captures the requested background surface without activating it',
  { skip: process.env.YCU_TEST_CHROME !== '1' || process.env.YCU_TEST_SCREENSHOT !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`
      <style>html { background: #1659ca }</style><main>后台截图</main>
      <script>function check() {
        if (!document.hidden) document.querySelector('main').textContent = '曾被激活';
      } check(); document.addEventListener('visibilitychange', check);</script>`));
    const dir = mkdtempSync('/tmp/ycu-screenshot-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--text', '后台截图');
      const path = `${dir}/后台.png`;
      const data = await page('screenshot', path);
      const png = readFileSync(path);
      assert.deepEqual(data, { tab, path, format: 'png', bytes: png.length });
      // For the very first pixel all PNG filter predictors are zero (RGB or RGBA).
      assert.equal(png[24], 8);
      assert.ok([2, 6].includes(png[25]));
      const chunks = [];
      for (let i = 8; i < png.length;) {
        const size = png.readUInt32BE(i);
        if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + size));
        i += size + 12;
      }
      assert.equal(inflateSync(Buffer.concat(chunks)).toString('hex', 1, 4), '1659ca');
      assert.equal((await page('screenshot', `${dir}/后台.jpg`)).format, 'jpeg');
      assert.equal((await cli('tabs')).tabs.find(item => item.tab === tab).active, false);
      assert.match((await page('read')).markdown, /后台截图/);
    } finally {
      await page('close');
    }
  });

test('real Chrome: run async files in the checked page and return JSON without replay',
  { skip: process.env.YCU_TEST_CHROME !== '1' || process.env.YCU_TEST_RUN !== '1' }, async t => {
    const origin = await serve(t, (req, res) => {
      res.setHeader('Content-Security-Policy', "script-src 'nonce-test'");
      res.end(`<main>执行前</main><script nonce="test">window.count = 0</script>`);
    });
    const dir = mkdtempSync('/tmp/ycu-script-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { tab } = await cli('open', origin);
    const run = code => {
      const path = `${dir}/操作.js`;
      writeFileSync(path, code);
      return cli('run', '--tab', tab, path, '--timeout', '5s');
    };
    try {
      await cli('wait', '--tab', tab, '--text', '执行前');
      assert.deepEqual(await run(`
        const main = document.querySelector('main');
        await new Promise(resolve => setTimeout(resolve, 10));
        main.textContent = '执行后 🦊';
        return { count: ++window.count, text: main.textContent }; // done`),
        { tab, result: { count: 1, text: '执行后 🦊' } });
      assert.match((await cli('read', '--tab', tab)).markdown, /执行后 🦊/);
      await assert.rejects(run('window.count++; throw Error("never-print-error");'), /SCRIPT_ERROR/);
      assert.equal((await run('return window.count;')).result, 2);
      await assert.rejects(run('return 12n;'), /INVALID_RESULT/);
      await assert.rejects(run('return (;'), /SCRIPT_ERROR/);
    } finally {
      await cli('close', '--tab', tab);
    }
  });

test('real Chrome: input button captions name controls and invalidate references even with fixed ARIA names',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const types = ['submit', 'button', 'reset'];
    const origin = await serve(t, (req, res) => res.end(`
      <main>按钮测试
        <input type="submit" value="预览">
        <input type="button" value="查看  详情">
        <input type="reset" value="清空">
        ${types.map(type => `<input type="${type}" value="预览" aria-label="固定${type}">`).join('')}
        <input type="text" role="button" value="never-print-text">
        <input type="password" value="never-print-password">
        <button onclick="for (const el of document.querySelectorAll('input[value=预览]')) el.value='确认'">改文案</button>
        <p>点击次数 <span id="count">0</span></p>
      </main><script>
        document.addEventListener('click', e => {
          if (e.target.matches('input')) document.getElementById('count').textContent++;
        });
      </script>`));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--text', '按钮测试');
      const first = await page('snapshot');
      assert.match(first.markdown, /button "查看 详情" click/);
      assert.match(first.markdown, /button "清空" click/);
      const targets = ['预览', ...types.map(type => `固定${type}`)].map(label => ref(first, label));
      await page('click', ref(first, '改文案'));
      for (const target of targets) await assert.rejects(page('click', target), /STALE_REF/);
      const body = (await page('read')).markdown;
      assert.match(body, /点击次数 0/);
      assert.doesNotMatch(body, /确认|查看 详情|清空/);
      const next = await page('snapshot', '-i');
      await page('click', ref(next, '确认'));
      assert.match((await page('read')).markdown, /点击次数 1/);
    } finally {
      await page('close');
    }
  });

test('real Chrome: check and uncheck respect native state, radio groups, cancellation and stale targets',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`
      <main>勾选测试
        <label><input id="box" type="checkbox" aria-checked="true" value="never-print-box">筛选</label>
        <label><input type="radio" name="order" checked>默认</label>
        <label><input type="radio" name="order" value="never-print-radio">最新</label>
        <label><input type="checkbox" disabled>禁用</label>
        <label><input type="checkbox" aria-readonly="true">只读</label>
        <label><input type="checkbox" id="partial">部分</label>
        <div role="checkbox" aria-checked="false" aria-label="自定义"></div>
        <label><input type="checkbox" onclick="event.preventDefault()">取消</label>
        <label><input type="checkbox" onchange="setTimeout(() => this.checked = false, 0)">回滚</label>
        <label><input type="checkbox" onchange="this.replaceWith(this.cloneNode())">替换</label>
        <button onclick="box.value='never-print-updated'">改值</button>
        <button onclick="history.pushState({}, '')">同址导航</button>
        <p id="events"></p>
      </main><script>
        partial.indeterminate = true;
        for (const type of ['click', 'input', 'change']) document.addEventListener(type, e => {
          if (e.target === box || e.target.type === 'radio') events.textContent += type + Number(e.target.checked);
        });
      </script>`));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--text', '勾选测试');
      const first = await page('snapshot');
      assert.match(first.markdown, /checkbox "筛选" unchecked check uncheck click/);
      assert.match(first.markdown, /checkbox "部分" mixed click/);
      assert.match(first.markdown, /radio "默认" checked check click/);
      for (const label of ['禁用', '只读', '部分', '自定义']) {
        await assert.rejects(page('check', ref(first, label)), /UNSUPPORTED_ACTION/);
      }
      await assert.rejects(page('uncheck', ref(first, '默认')), /UNSUPPORTED_ACTION/);
      for (const label of ['取消', '回滚', '替换']) {
        await assert.rejects(page('check', ref(first, label)), /VALUE_MISMATCH/);
      }
      const box = ref(first, '筛选');
      assert.equal((await page('uncheck', box)).checked, false);
      assert.equal((await page('check', box)).checked, true);
      await assert.rejects(page('uncheck', box), /STALE_REF/);
      assert.equal((await page('check', ref(first, '最新'))).checked, true);
      const patch = await page('diff');
      assert.match(patch.markdown, /^\+ @.*checkbox "筛选" checked/m);
      assert.match(patch.markdown, /^\+ @.*radio "默认" unchecked/m);
      assert.match(patch.markdown, /^\+ @.*radio "最新" checked/m);
      const next = await page('snapshot', '-i');
      await page('check', ref(next, '最新'));
      await page('check', ref(next, '筛选'));
      assert.equal((await page('uncheck', ref(next, '筛选'))).checked, false);
      for (const label of ['改值', '同址导航']) {
        const snap = await page('snapshot');
        await page('click', ref(snap, label));
        await assert.rejects(page('check', ref(snap, '筛选')), /STALE_REF/);
      }
      assert.equal((await page('diff')).reset, true);
      assert.match((await page('read')).markdown, /click1input1change1click1input1change1click0input0change0$/);
    } finally {
      await page('close');
    }
  });

test('real Chrome: native single-select uses the observed option, checks rollback and never echoes values',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    const origin = await serve(t, (req, res) => res.end(`
      <main>选择测试
        <select id="city" aria-label="地区">
          <option>全部</option><option hidden>never-print-hidden</option>
          <optgroup label="华东"><option value="never-print-id">上海</option>
            <option value="never-print-id">上海</option></optgroup>
          <optgroup disabled><option>锁定</option></optgroup>
        </select>
        <select multiple aria-label="多选"><option>never-print-multiple</option></select>
        <select aria-label="超长">${'<option>never-print-oversized</option>'.repeat(501)}</select>
        <select aria-label="回滚" onchange="this.selectedIndex=0"><option>甲</option><option>乙</option></select>
        <button onclick="city.options[2].replaceWith(city.options[2].cloneNode(true))">替换</button>
        <button onclick="city.options[2].value='mutated'">改值</button>
        <p id="events"></p>
      </main><script>
        for (const type of ['input', 'change']) document.addEventListener(type, e => {
          if (e.target === city) events.textContent += type + city.selectedIndex;
        });
      </script>`));
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--text', '选择测试');
      const first = await page('snapshot');
      const city = ref(first, '地区');
      assert.match(first.markdown, /o1:"全部" selected o3:"华东 \/ 上海" o4:"华东 \/ 上海" o5:"锁定" disabled select/);
      for (const token of ['o2', 'o5', 'o6']) {
        await assert.rejects(page('select', city, token), /UNSUPPORTED_ACTION/);
      }
      await assert.rejects(page('select', ref(first, '多选'), 'o1'), /UNSUPPORTED_ACTION/);
      assert.match(first.markdown, /"超长" options-omitted press hover$/m);
      await assert.rejects(page('select', ref(first, '超长'), 'o1'), /UNSUPPORTED_ACTION/);
      await assert.rejects(page('select', ref(first, '回滚'), 'o2'), /VALUE_MISMATCH/);
      assert.equal((await page('select', city, 'o1')).matched, true);
      assert.equal((await page('select', city, 'o4')).matched, true);
      const body = (await page('read')).markdown;
      assert.match(body, /input3change3$/);
      assert.doesNotMatch(body, /上海/);
      const patch = await page('diff');
      assert.match(patch.markdown, /^\+ @.*o4:"华东 \/ 上海" selected/m);
      await assert.rejects(page('select', city, 'o1'), /STALE_REF/);
      for (const label of ['替换', '改值']) {
        const snap = await page('snapshot', '-i');
        await page('click', ref(snap, label));
        await assert.rejects(page('select', ref(snap, '地区'), 'o3'), /STALE_REF/);
      }
      assert.match((await page('read')).markdown, /input3change3$/);
    } finally {
      await page('close');
    }
  });

// Opt-in only. Use a connected test profile; this creates two background tabs.
test('real Chrome: background search, paged reads, diff, scrolling, history and verified close', { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
  const html = readFileSync(new URL('search.html', import.meta.url));
  const url = await serve(t, (req, res) => res.end(html));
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
  assert.equal(changed.markdown, `- @${full.snapshotId}:e1 textbox "关键词" nonempty fill press hover\n` +
    `+ @${changed.snapshotId}:e1 textbox "关键词" empty fill press hover`);
  await page('fill', `@${changed.snapshotId}:e1`, query);
  const reversed = await page('diff');
  assert.equal(reversed.markdown, `- @${changed.snapshotId}:e1 textbox "关键词" empty fill press hover\n` +
    `+ @${reversed.snapshotId}:e1 textbox "关键词" nonempty fill press hover`);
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

test('real Chrome: read nested same-origin frames without changing references or following redirects',
  { skip: process.env.YCU_TEST_CHROME !== '1' }, async t => {
    let foreignLoads = 0;
    const foreign = await serve(t, (req, res) => {
      foreignLoads++;
      res.end('<main>never-print-foreign</main>');
    });
    const origin = await serve(t, (req, res) => {
      switch (req.url.split('?')[0]) {
        case '/': return res.end(`<!doctype html><nav id="label">never-print-parent-label</nav>
          <main><h1>主文档</h1>
            <iframe id="article" src="/article?never-print-query"></iframe>
            <iframe src="/redirect"></iframe><iframe sandbox src="/private"></iframe>
            <iframe srcdoc="never-print-srcdoc"></iframe><iframe hidden src="/private"></iframe>
            <p id="status"></p><button onclick="document.querySelector('#article').remove()">移除子页</button>
          </main><script>onload = () => document.querySelector('#status').textContent = '已载入'</script>`);
        case '/article': return res.end(`<nav>never-print-nav</nav><main><h2>文章 🦊</h2>
          <p hidden>never-print-hidden</p><input type="password" value="never-print-password">
          <textarea>never-print-value</textarea><iframe src="/note"></iframe>尾注</main>`);
        case '/note': return res.end(`<nav id="label">子页按钮</nav><main>
          <button aria-labelledby="label">never-print-fallback</button><p>[iframe 9] @s7:e1</p></main>`);
        case '/redirect': res.writeHead(302, { Location: foreign }); return res.end();
        default: return res.end('<main>never-print-private</main>');
      }
    });
    const { tab } = await cli('open', origin);
    const page = (action, ...args) => cli(action, '--tab', tab, ...args);
    try {
      await page('wait', '--text', '已载入');
      const snapshot = await page('snapshot', '-i');
      assert.doesNotMatch(snapshot.markdown, /子页按钮/);
      const plain = (await page('read')).markdown;
      assert.doesNotMatch(plain, /文章|子页按钮/);
      assert.equal(plain.match(/\[iframe 未读取\]/g).length, 4);
      const expanded = (await page('read', '--frames')).markdown;
      assert.equal(expanded, plain.replace('[iframe 未读取]', [
        '[iframe 1]', '## 文章 🦊', '[iframe 2]', '子页按钮', '\\[iframe 9\\] \\@s7:e1',
        '[/iframe 2]', '尾注', '[/iframe 1]',
      ].join('\n')));
      let part = await page('read', '--frames', '--limit', 25);
      await page('click', ref(snapshot, '移除子页'));
      assert.doesNotMatch((await page('read', '--frames')).markdown, /文章/);
      let assembled = part.markdown;
      while (part.nextCursor) {
        part = await page('read', '--cursor', part.nextCursor);
        assembled += part.markdown;
      }
      assert.equal(assembled, expanded);
      assert.equal(foreignLoads, 1);
    } finally {
      await page('close');
    }
  });
