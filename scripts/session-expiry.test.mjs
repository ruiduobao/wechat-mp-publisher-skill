import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expiryStatus } from './session-expiry.mjs';

test('只有会话级记录时无法计算剩余时间', () => {
  assert.deepEqual(expiryStatus([{ session: true, hours: -1 }], 24), { status: 'unknown', hours: null, code: 4 });
  assert.deepEqual(expiryStatus([], 24), { status: 'needs-qr', hours: null, code: 5 });
});

test('按最早的持久到期时间区分到期、提醒及正常', () => {
  const classify = hours => expiryStatus([{ session: true, hours: -1 }, { session: false, hours: 48 }, { session: false, hours }], 24);
  assert.deepEqual(classify(0), { status: 'needs-qr', hours: 0, code: 5 });
  assert.deepEqual(classify(23.9), { status: 'expiring', hours: 23.9, code: 3 });
  assert.deepEqual(classify(24), { status: 'ok', hours: 24, code: 0 });
});
