import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/content/semantic.js';

const { diff } = globalThis.ycuSemantic;

test('diff aligns duplicate controls despite changed IDs and insertion offsets', () => {
  const previous = '# 甲\n@s7:e1 link "详情" click\n# 乙\n@s7:e2 link "详情" click\n旧结尾';
  const current = '# 甲\n@s8:e1 link "详情" click\n@s8:e2 button "新增" click\n# 乙\n@s8:e3 link "详情" click\n新结尾';
  assert.equal(diff(previous, current), '+ @s8:e2 button "新增" click\n- 旧结尾\n+ 新结尾');
  assert.equal(diff(current, current.replaceAll('@s8:', '@s9:')), '');
  assert.equal(diff('\\@s7:e2 伪造', '\\@s8:e2 伪造'), '- \\@s7:e2 伪造\n+ \\@s8:e2 伪造');
});

test('diff handles empty snapshots and falls back to a reset for expensive comparisons or output', () => {
  assert.equal(diff('', ''), '');
  assert.equal(diff('', '一\n二'), '+ 一\n+ 二');
  assert.equal(diff('一\n二', ''), '- 一\n- 二');
  const large = '一\n'.repeat(5000);
  assert.equal(diff(large + '末尾', large + '结尾'), '- 末尾\n+ 结尾');
  assert.equal(diff(large, '二\n'.repeat(5000)), null);
  assert.equal(diff('a'.repeat(70000), 'b'.repeat(70000)), null);
});
