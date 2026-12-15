'use strict';

/* 观察哨自检：不连 Kafka / 看板，验「只唤 to[0]、白名单、去重、失败降级」与真实清单字段。
 * 用法：node taskbus/tests/observer-selftest.js（或 npm run test:observer）
 */
const assert = require('node:assert');
const contract = require('../../src/taskbus/contract');
const { observeHead, isWakeable } = require('../observer');
const catalog = require('../../src/services/catalog');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}：${error.message}`);
    process.exitCode = 1;
  }
}

function deps({ allow = ['a', 'b', 'c'], fail = false } = {}) {
  const records = [];
  const calls = [];
  return {
    records,
    calls,
    opts: {
      wakeableOf: (id) => allow.includes(id),
      wakeUp: async (id) => {
        calls.push(id);
        if (fail) throw new Error('board offline');
        return {
          ok: true, status: 200, result: 'ready',
          cascade: { started: [], skipped: [], failed: [] },
        };
      },
      write: async (record) => { records.push(record); },
      log: () => {},
    },
  };
}

function headFor(to, step = 0) {
  const taskId = contract.snowflakeId();
  return { taskId, head: contract.makeHead({ taskId, from: 'me', to, step }) };
}

async function main() {
  await test('首轮 [a,b]：只唤起 to[0]=a，链后面的 b 绝不提前拉起', async () => {
    const d = deps();
    const { head } = headFor(['a', 'b']);
    const result = await observeHead(contract.encode(head), d.opts);
    assert.strictEqual(result.target, 'a');
    assert.deepStrictEqual(d.calls, ['a']);
    const observed = d.records.find((r) => r.type === 'task.observed');
    assert.deepStrictEqual(observed.to, ['a', 'b']);
    assert.strictEqual(observed.head, 'a');
  });

  await test('并发链 [c]：独立 head 唤起 c', async () => {
    const d = deps();
    const { head } = headFor(['c']);
    await observeHead(contract.encode(head), d.opts);
    assert.deepStrictEqual(d.calls, ['c']);
  });

  await test('a 剥头后的 [b]（step=1）：此时才唤起 b', async () => {
    const d = deps();
    const { head } = headFor(['b'], 1);
    const result = await observeHead(contract.encode(head), d.opts);
    assert.strictEqual(result.target, 'b');
    assert.deepStrictEqual(d.calls, ['b']);
  });

  await test('白名单外的服务不唤起，但仍登记观察', async () => {
    const d = deps({ allow: ['a'] });
    const { head } = headFor(['b']);
    const result = await observeHead(contract.encode(head), d.opts);
    assert.strictEqual(result.wake, 'not-wakeable');
    assert.deepStrictEqual(d.calls, []);
    assert.strictEqual(d.records.filter((r) => r.type === 'task.observed').length, 1);
  });

  await test('同一节点重复 head 去重，只唤起一次', async () => {
    const d = deps();
    const { head } = headFor(['a']);
    await observeHead(contract.encode(head), d.opts);
    const again = await observeHead(contract.encode(head), d.opts);
    assert.strictEqual(again.wake, 'deduped');
    assert.deepStrictEqual(d.calls, ['a']);
  });

  await test('坏消息跳过，不写流水也不唤起', async () => {
    const d = deps();
    const result = await observeHead('not json', d.opts);
    assert.strictEqual(result.reason, 'bad-message');
    assert.strictEqual(d.records.length, 0);
    assert.deepStrictEqual(d.calls, []);
  });

  await test('看板不可达：记失败流水但不抛、不阻断观察', async () => {
    const d = deps({ fail: true });
    const { head } = headFor(['a']);
    const result = await observeHead(contract.encode(head), d.opts);
    assert.strictEqual(result.wake, 'error');
    const wakeRecord = d.records.find((r) => r.type === 'task.wake');
    assert.strictEqual(wakeRecord.ok, false);
  });

  await test('真实清单：wakeable 字段生效且没有 unknown-field 告警', async () => {
    const loaded = catalog.services();
    for (const id of ['KnowledgeSearch', 'CrawlService']) {
      const service = loaded.list.find((item) => item.id === id);
      assert.strictEqual(service.wakeable, true, `${id} 应显式声明 wakeable`);
    }
    assert.strictEqual(loaded.list.find((item) => item.id === 'Wiki').wakeable, undefined);
    const unknown = loaded.issues.filter((issue) => issue.code === 'unknown-field');
    assert.strictEqual(unknown.length, 0, `不该有未知字段告警：${JSON.stringify(unknown)}`);
  });

  await test('isWakeable 只认显式授权且有启动脚本的服务', async () => {
    assert.strictEqual(isWakeable('KnowledgeSearch'), true);
    assert.strictEqual(isWakeable('CrawlService'), true);
    assert.strictEqual(isWakeable('Wiki'), false);
    assert.strictEqual(isWakeable('not-a-service'), false);
  });

  console.log(`\n${passed} 项通过`);
}

main();
