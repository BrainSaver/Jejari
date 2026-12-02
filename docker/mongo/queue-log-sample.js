// queue_log 예시 데이터 — 관리자 실시간 현황(A-04) "대기열 다시 보기" 카드를 확인하려고 운행 하나에 가짜 대기열 기록을 넣는다.
// (김성원 2026-12-02)
//
// 넣기 (로컬):
//   (echo 'var RUN_ID=9001'; cat docker/mongo/queue-log-sample.js) | docker compose exec -T mongo bash -c 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin'
// 넣기 (공용 서버): 위 명령에서 `docker compose` → `docker compose -f compose.yaml -f deploy/compose.server.yaml`
// 지우기: 맨 앞을 echo 'var RUN_ID=9001, MODE="delete"' 로
//
// - 표시: 모든 문서에 sample: true. 지우기는 이 표시가 있는 문서만 지운다 (진짜 기록은 건드리지 않음)
// - 보관: expire_at = 넣은 때 + 1일 → 지우지 않아도 TTL 인덱스가 하루 뒤 지운다
// - 회원 번호: 990000001부터 (실제 회원과 겹치지 않게). 화면 말풍선에만 보이고 다른 테이블과 잇지 않는다
// - 모양: MongoQueueLogSink가 쓰는 것과 같다. 순번은 enter.lua 규칙(점수 = 진입 시각 + 위험 점수 × 1초,
//   initial_rank = 점수 ≤ 지금인 사람 + 1)으로 흉내 내고, 입장은 초당 ADMIT명씩 맨 앞부터
// - mongosh에 표준 입력으로 넣으면 문장마다 결과를 찍으므로 전체를 함수 하나로 감쌌다 (마지막 두 줄만 출력)
// - 시각: 지금보다 10분 전에 시작한 약 4분짜리 대기열 (사람 PEOPLE명, 앞쪽에 몰려 들어옴). 3%는 기다리다 나감(LEFT).
//   TIMEOUT(대기 기록 1시간 만료)은 4분짜리 줄에서 생길 수 없어 넣지 않음

var RUN_ID = (typeof RUN_ID === 'undefined') ? 9001 : RUN_ID;
var MODE = (typeof MODE === 'undefined') ? 'insert' : MODE;
var PEOPLE = (typeof PEOPLE === 'undefined') ? 1500 : PEOPLE;
var ADMIT = (typeof ADMIT === 'undefined') ? 12 : ADMIT; // 초당 입장

(function () {

const coll = db.getSiblingDB('jejari').getCollection('queue_log');
const old = coll.deleteMany({ run_id: NumberLong(String(RUN_ID)), sample: true }).deletedCount;
if (MODE === 'delete') {
  print(`queue_log sample: 운행 ${RUN_ID}의 예시 문서 ${old}건 지움`);
  return;
}

let seed = 20261202;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

const t0 = Date.now() - 10 * 60 * 1000;
const people = [];
for (let i = 0; i < PEOPLE; i++) {
  const e = Math.floor(Math.pow(rnd(), 1.6) * 150000); // 앞 2분 반에 몰림
  const r = rnd();
  const risk = r < 0.82 ? Math.round(rnd() * 20) : r < 0.94 ? 40 + Math.round(rnd() * 20) : 80 + Math.round(rnd() * 20);
  people.push({ e, risk, pen: risk * 1000, member: 990000001 + i });
}
people.sort((a, b) => a.e - b.e);
people.forEach((p, i) => (p.ticket = i + 1));

// 1초씩 흘려 보내며 줄을 흉내 낸다
const line = [];
let idx = 0;
for (let t = 0; t <= 600000 && (idx < people.length || line.length); t += 1000) {
  while (idx < people.length && people[idx].e <= t) {
    const p = people[idx++];
    p.score = p.e + p.pen;
    p.init = line.filter((q) => q.score <= p.e).length + 1;
    line.push(p);
    line.sort((a, b) => a.score - b.score || a.ticket - b.ticket);
    p.adj = line.indexOf(p) + 1;
    const x = rnd();
    if (x < 0.03) p.leaveAt = p.e + 2000 + Math.floor(rnd() * 20000); // 3%는 기다리다 나감
  }
  for (const q of line.slice()) {
    if (q.leaveAt && q.leaveAt <= t) {
      line.splice(line.indexOf(q), 1);
      q.reason = 'LEFT';
    }
  }
  let n = 0;
  for (const q of line.slice()) {
    if (n >= ADMIT) break;
    line.splice(line.indexOf(q), 1);
    q.admitted = t + Math.floor(rnd() * 900);
    q.reason = 'ADMITTED';
    n++;
  }
}

const keep = Date.now() + 24 * 3600 * 1000;
const D = (off) => new Date(t0 + off);
const docs = people.map((p) => ({
  member_id: NumberLong(String(p.member)),
  run_id: NumberLong(String(RUN_ID)),
  session_id: null,
  ticket_no: NumberLong(String(p.ticket)),
  entered_at: D(p.e),
  expire_at: new Date(keep),
  risk_score: p.risk,
  penalty_ms: NumberLong(String(p.pen)),
  initial_rank: NumberLong(String(p.init)),
  adjusted_rank: NumberLong(String(p.adj)),
  admitted_at: p.admitted != null ? D(p.admitted) : null,
  left_at: p.reason === 'LEFT' ? D(p.leaveAt) : null,
  left_reason: p.reason || null,
  sample: true,
}));
// 같은 명의(CI) 다른 계정·다른 운행 동시 대기로 거절된 시도 25건
for (let i = 0; i < 25; i++) {
  docs.push({
    member_id: NumberLong(String(990100001 + i)), run_id: NumberLong(String(RUN_ID)), session_id: null, ticket_no: null,
    entered_at: D(Math.floor(rnd() * 60000)), expire_at: new Date(keep), risk_score: 0,
    penalty_ms: null, initial_rank: null, adjusted_rank: null, admitted_at: null, left_at: null,
    left_reason: 'REJECTED_DUPLICATE', sample: true,
  });
}
coll.insertMany(docs, { ordered: false });

const by = {};
docs.forEach((d) => (by[d.left_reason] = (by[d.left_reason] || 0) + 1));
print(`queue_log sample: 운행 ${RUN_ID}에 ${docs.length}건 넣음 (이전 예시 ${old}건 지움) ${JSON.stringify(by)}`);
print('관리자 화면 → 실시간 현황 → 이 운행 → 대기열 다시 보기 [다시 읽기]');
})();
