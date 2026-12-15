'use strict';

/* 任务链契约自检：不连 Kafka / Redis，验雪花 ID、链展开、判归属、剥头、幂等与校验。
 * 用法：node taskbus/tests/contract-selftest.js（或 npm run selftest）
 */
const assert = require('node:assert');
const c = require('../../src/taskbus/contract');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}：${error.message}`);
    process.exitCode = 1;
  }
}

test('雪花 ID：19 位定长字符串，同毫秒不重复且字典序即时间序', () => {
  c.setWorkerId(18); // Wiki
  const now = Date.now();
  const ids = Array.from({ length: 5 }, () => c.snowflakeId(now));
  assert.ok(ids.every((id) => typeof id === 'string' && new RegExp(`^\\d{${c.ID_WIDTH}}$`).test(id)));
  assert.strictEqual(new Set(ids).size, 5);
  assert.deepStrictEqual([...ids].sort(), ids);
  const later = c.snowflakeId(now + 10);
  assert.ok(later > ids[4]);
});

test('雪花 ID：不同 worker 同毫秒不冲突；时钟回拨不产生重复', () => {
  const now = Date.now();
  c.setWorkerId(18);
  const a = c.snowflakeId(now);
  c.setWorkerId(117);
  const b = c.snowflakeId(now);
  assert.notStrictEqual(a, b);
  const back = c.snowflakeId(now - 5000);
  assert.ok(back > b, '回拨后仍应单调递增');
});

test('workerId 越界被拒', () => {
  assert.throws(() => c.setWorkerId(1024), RangeError);
  c.setWorkerId(18);
});

test('展开 [[a,b],[c]]：两条 head、expected=3、taskId 同源', () => {
  const taskId = c.snowflakeId();
  const plan = [['a', 'b'], ['c']];
  const heads = c.expandChains(plan, { taskId, from: 'me', traceId: 'tr-1' });
  assert.strictEqual(heads.length, 2);
  assert.deepStrictEqual(heads.map((h) => h.to), [['a', 'b'], ['c']]);
  assert.strictEqual(c.expectedNodes(plan), 3);
  assert.ok(heads.every((h) => h.taskId === taskId && h.traceId === 'tr-1' && h.step === 0));
});

test('判归属：只有 a / c 消费，b 不理首轮 head', () => {
  const heads = c.expandChains([['a', 'b'], ['c']], { taskId: c.snowflakeId(), from: 'me' });
  const hits = [heads[0], heads[1]].flatMap((h) => ['a', 'b', 'c'].filter((id) => c.isFor(h, id)));
  assert.deepStrictEqual(hits.sort(), ['a', 'c']);
  assert.strictEqual(c.isFor(heads[0], 'b'), false);
});

test('剥头：[a,b] → [b] step=1；链尾 [b] → null', () => {
  const first = c.makeHead({ taskId: c.snowflakeId(), from: 'me', to: ['a', 'b'] });
  const second = c.nextHead(first, 'a');
  assert.deepStrictEqual(second.to, ['b']);
  assert.strictEqual(second.step, 1);
  assert.strictEqual(second.from, 'a');
  assert.strictEqual(second.taskId, first.taskId);
  assert.strictEqual(c.nextHead(second, 'b'), null);
});

test('幂等键区分节点，重投同一节点不产生新键', () => {
  const taskId = c.snowflakeId();
  const h1 = c.makeHead({ taskId, from: 'me', to: ['a', 'b'] });
  const h2 = c.nextHead(h1, 'a');
  assert.notStrictEqual(c.idempotencyKey(h1), c.idempotencyKey(h2));
  assert.strictEqual(c.idempotencyKey(h1), c.idempotencyKey(c.decode(c.encode(h1))));
});

test('body 不可变载荷、head 编解码往返', () => {
  const taskId = c.snowflakeId();
  const body = c.makeBody({ taskId, content: { text: 'hello' } });
  assert.strictEqual(body.taskId, taskId);
  assert.deepStrictEqual(body.content, { text: 'hello' });
  const head = c.makeHead({ taskId, from: 'me', to: ['a', 'b'], step: 2 });
  assert.deepStrictEqual(c.decode(c.encode(head)), head);
});

test('非法输入被拒：to 为空、taskId 非数字、step 负数', () => {
  const taskId = c.snowflakeId();
  assert.throws(() => c.makeHead({ taskId, from: 'me', to: [] }), TypeError);
  assert.throws(() => c.makeHead({ taskId: 'abc', from: 'me', to: ['a'] }), TypeError);
  assert.throws(() => c.makeHead({ taskId, from: 'me', to: ['a'], step: -1 }), TypeError);
  assert.throws(() => c.expandChains([], { taskId, from: 'me' }), TypeError);
});

console.log(`\n${passed} 项通过`);
