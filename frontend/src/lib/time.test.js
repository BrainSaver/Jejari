// node --test (npm test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seoulLocal } from './time.js';

test('UTC Instant는 서울 시각으로 바꾼다', () => {
  assert.equal(seoulLocal('2026-11-30T01:22:57.483145Z'), '2026-11-30T10:22:57');
  assert.equal(seoulLocal('2026-11-30T20:00:00Z'), '2026-12-01T05:00:00'); // 날짜가 넘어감
  assert.equal(seoulLocal('2026-11-30T10:00:00+09:00'), '2026-11-30T10:00:00');
});

test('시간대 없는 LocalDateTime(이미 서울)은 그대로', () => {
  assert.equal(seoulLocal('2026-11-30T10:22:57'), '2026-11-30T10:22:57');
  assert.equal(seoulLocal(null), null);
  assert.equal(seoulLocal(''), '');
});
