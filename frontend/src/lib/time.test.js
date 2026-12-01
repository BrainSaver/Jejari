// node --test (npm test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, isSaleOpen, lastOpenDate, saleOpenAt, seoulLocal } from './time.js';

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

test('addMonths는 Oracle ADD_MONTHS와 같다 (말일은 말일로)', () => {
  assert.equal(addMonths('2026-12-01', 2), '2027-02-01');
  assert.equal(addMonths('2026-12-30', 2), '2027-02-28'); // 2월에 30일이 없음
  assert.equal(addMonths('2026-12-31', -2), '2026-10-31');
  assert.equal(addMonths('2027-02-28', -2), '2026-12-31'); // 2월 말일 → 12월 말일
  assert.equal(addMonths('2027-04-30', -2), '2027-02-28');
  assert.equal(addMonths('2027-01-15', -2), '2026-11-15'); // 해가 넘어감
});

test('표는 출발 2개월 전 오전 7시에 열린다', () => {
  assert.equal(saleOpenAt('2027-02-01'), '2026-12-01T07:00:00');
  assert.equal(isSaleOpen('2027-02-01', '2026-12-01T06:59:59'), false);
  assert.equal(isSaleOpen('2027-02-01', '2026-12-01T07:00:00'), true);
  assert.equal(isSaleOpen('2027-02-02', '2026-12-01T09:00:00'), false);
});

test('고를 수 있는 마지막 날: 7시 전에는 하루 짧다', () => {
  assert.equal(lastOpenDate('2026-12-01T09:00:00'), '2027-02-01');
  assert.equal(lastOpenDate('2026-12-01T06:30:00'), '2027-01-31');
  // 12-31 오전: 2월 말일(28일)까지 열림 (ADD_MONTHS(2-28, -2) = 12-31)
  assert.equal(lastOpenDate('2026-12-31T08:00:00'), '2027-02-28');
  assert.equal(lastOpenDate('2026-12-30T08:00:00'), '2027-02-27');
});
