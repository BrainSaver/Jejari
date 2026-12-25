// node --test (npm test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeNext } from './safeNext.js';

const BASE = 'https://jejari.example';

test('같은 사이트 경로는 그대로 돌려준다', () => {
  assert.equal(safeNext('/queue/123', BASE), '/queue/123');
  assert.equal(safeNext('/pay/9?from=offer#top', BASE), '/pay/9?from=offer#top');
  assert.equal(safeNext('/', BASE), '/');
});

test('다른 사이트로 가는 주소는 / 로 바꾼다', () => {
  for (const n of [
    '//evil.com',
    '/\\evil.com',          // 브라우저가 \ 를 / 로 읽음
    '/\\/evil.com',
    '/\t/evil.com',         // 탭·줄바꿈은 파서가 지움 → //evil.com
    '/\n/evil.com',
    'https://evil.com',
    'javascript:alert(1)',
    'evil.com',
  ]) {
    assert.equal(safeNext(n, BASE), '/', JSON.stringify(n));
  }
});

test('해석하면 // 로 시작하는 경로가 되는 주소도 막는다', () => {
  assert.equal(safeNext('/.//evil.com', BASE), '/');
  assert.equal(safeNext('/a/..//evil.com', BASE), '/');
});

test('값이 없거나 문자열이 아니면 / ', () => {
  assert.equal(safeNext(null, BASE), '/');
  assert.equal(safeNext('', BASE), '/');
  assert.equal(safeNext(undefined, BASE), '/');
});
