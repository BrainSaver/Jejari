import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSse } from './client.js';

test('이벤트 이름과 JSON data를 읽는다', () => {
  const { events, rest } = parseSse('event:notification\nid:7\ndata:{"notificationId":7,"type":"WAITLIST_OFFER"}\n\n');
  assert.deepEqual(events, [{ event: 'notification', data: { notificationId: 7, type: 'WAITLIST_OFFER' } }]);
  assert.equal(rest, '');
});

test('주석(ping)은 버리고, 끝나지 않은 뒷부분은 다음 조각을 기다린다', () => {
  const a = parseSse(':ping\n\nevent:ready\ndata:{}\n\nevent:notifi');
  assert.deepEqual(a.events, [{ event: 'ready', data: {} }]);
  const b = parseSse(a.rest + 'cation\ndata:{"notificationId":8}\n\n');
  assert.deepEqual(b.events, [{ event: 'notification', data: { notificationId: 8 } }]);
});

test('CRLF와 data 여러 줄', () => {
  const { events } = parseSse('data: 첫 줄\r\ndata: 둘째 줄\r\n\r\n');
  assert.deepEqual(events, [{ event: 'message', data: '첫 줄\n둘째 줄' }]);
});
