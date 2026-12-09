import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SPEEDS, band, build, countLe, defaultSpeed, fmtClock, series, stateAt, summary } from './queueReplay.js';

// [entered, penaltyMs, riskScore, initialRank, adjustedRank, admitted, left, reason, memberId, ticketNo]
const TL = {
  t0: 1_700_000_000_000,
  entryTtlSec: 60,
  rows: [
    [0, 0, 0, 1, 1, 3000, null, 'A', 1, 1],
    [500, 40000, 40, 2, 4, 9000, null, 'A', 2, 2], // 40점: 40초 뒤로 → 1000ms에 들어온 3번보다 뒤
    [1000, 0, 0, 3, 2, 4000, null, 'A', 3, 3],
    [1500, 0, 10, 4, 3, null, 2500, 'L', 4, 4],
    [2000, 0, null, null, null, null, null, 'R', 5, null],
    [2500, 0, 85, 5, 5, null, null, 'T', 6, 5],
    [3000, 0, 0, 6, 5, null, null, 'W', 7, 6],
  ],
};

describe('queueReplay', () => {
  const m = build(TL);

  it('점수대', () => {
    assert.deepEqual([band(null), band(29.9), band(30), band(69), band(70)], ['n', 'n', 'm', 'm', 'h']);
  });

  it('중복 거절은 줄에 넣지 않고 따로 센다', () => {
    assert.equal(m.total, 6);
    assert.deepEqual(m.rejected, [2000]);
  });

  it('시각 t의 줄: 2초에는 1·3·4·2번 (2번은 위험 점수로 맨 뒤)', () => {
    const s = stateAt(m, 2200);
    assert.deepEqual(s.line.map((x) => x.member), [1, 3, 4, 2]);
    assert.equal(s.waiting, 4);
    assert.equal(s.rejected, 1);
  });

  it('입장·이탈·시간 초과는 끝 시각에 줄에서 빠진다', () => {
    const s = stateAt(m, 5000);
    assert.deepEqual(s.line.map((x) => x.member), [6, 7, 2]); // 2번은 패널티 40초로 여전히 맨 뒤
    assert.equal(s.admitted, 2);
    assert.equal(s.left, 1);
    assert.equal(stateAt(m, 62_500).timeouts, 1);
  });

  it('최근 5초 입장 속도', () => {
    assert.ok(Math.abs(stateAt(m, 5000).rate - 2 / 5) < 1e-9);
  });

  it('그래프 칸의 줄 인원', () => {
    const s = series(m, 10);
    assert.equal(s.length, 10);
    assert.ok(Math.max(...s.map((x) => x.waiting)) > 0);
    assert.equal(s.reduce((a, x) => a + x.admitted, 0), 3);
  });

  it('점수대별 요약: 밀린 칸과 평균 대기', () => {
    const [n, mid, h] = summary(m);
    assert.equal(mid.n, 1);
    assert.equal(mid.push, 2);
    assert.equal(mid.waitMs, 8500);
    assert.equal(h.n, 1);
    assert.equal(n.admitted, 2);
  });

  it('도우미', () => {
    assert.equal(countLe([1, 2, 2, 5], 2), 3);
    assert.equal(fmtClock(62_000), '1:02');
    assert.equal(fmtClock(3_723_000), '1:02:03');
    assert.equal(defaultSpeed(30_000), 0.5);
    assert.equal(defaultSpeed(10 * 60_000), 10);
    assert.equal(defaultSpeed(3_000), 0.1); // 아주 짧은 구간은 가장 느린 배속
    assert.equal(SPEEDS[0], 0.1);
  });
});
