# 대기열 기록 (queue_log) 적재

작성자: 김성원 · 2026-12-02 · 코드: `src/main/java/com/jejari/queue/log/MongoQueueLogSink.java`, `QueueLogConfig.java` · 테스트: `MongoQueueLogSinkTest`(단위 5), `MongoQueueLogSinkInfraTest`(MongoDB 7) · ERD 컬럼 변경 없음 (인덱스 2개는 반영 요청, [팀 확인 요청 21번](../팀-확인-요청.md))

> 다른 팀원이 1~2분 안에 이해할 수 있게 짧게 씁니다.

## 한 줄 요약

대기열에 **한 번 줄 설 때마다 MongoDB `queue_log`에 문서 한 개**가 생기고, 입장하거나 빠지면 같은 문서에 결과가 붙는다. "위험 점수로 순번을 의도한 만큼 밀었나"와 "예상 대기 시간이 맞았나"를 나중에 확인하는 근거다. 저장은 뒤에서 해서 줄 서기 응답은 기다리지 않는다.

## 문서 하나의 일생

```
진입(ENTERED)          insert  {member_id, run_id, ticket_no, entered_at, expire_at,
                               risk_score, penalty_ms, initial_rank, adjusted_rank,
                               admitted_at: null, left_reason: null}
  ├ 입장(ADMITTED)      update  admitted_at, left_reason = ADMITTED
  ├ 이탈(LEFT)          update  left_at, left_reason = LEFT  (이미 ADMITTED면 그대로)
  └ 아무 일 없이 1시간   update  left_reason = TIMEOUT     (5분 주기, queue.entry_ttl_sec 지남)
중복 거절(REJECTED_DUPLICATE)  insert  left_reason = REJECTED_DUPLICATE (줄에 서지 못한 시도)
```

- 갱신은 "그 운행·그 회원의 결과 없는 문서"를 찾는다. 회원당 동시에 서 있는 줄은 하나라 대상이 하나다.
- 다시 줄 서면 새 문서가 생긴다. 이전 진입은 건드리지 않는다.
- `expire_at` = `entered_at` + `queue_log.retention_days`(30일), TTL 인덱스가 지운다.

## 왜 이렇게 했나

| 고민 | 고른 것 | 이유 |
|---|---|---|
| 줄 서기 응답이 Mongo를 기다려야 하나 | 큐에 넣고 바로 돌아옴. 전용 스레드 1개가 최대 500건씩 bulk 저장 | 대기열은 초당 수천 건이 들어오는 곳이라 Mongo가 느려지면 줄 서기가 같이 느려진다. 로그인 기록(`LoginAttemptLog`)과 같은 방식 |
| 입장이 진입보다 먼저 저장되면? | 스레드 하나가 **순서대로**(ORDERED bulk) 저장 | insert가 항상 그 진입의 update보다 먼저 간다 |
| Kafka를 거칠까 | 안 거침 (DB설계서 6.1과 다름, 팀 확인 요청 6번) | 위험 점수에 쓰지 않는 분석용 기록이라 잃어도 판매에 영향이 없다. Kafka를 쓰면 토픽·컨슈머·재시도 규칙이 하나씩 더 생긴다 |
| Mongo가 죽으면 | 큐(5만 건)가 차면 버리고 10초에 한 번 경고. 저장 실패 묶음도 버림 | 분석용 기록 때문에 대기열이 멈추면 안 된다 |
| 갱신이 느려지지 않게 | 인덱스 `{run_id, member_id}`, `{left_reason, entered_at}` | 기존 `{run_id, entered_at}`만으로는 운행 하나의 진입 전체를 훑는다. 앱이 기동할 때 만들고(있으면 그대로) `mongo-init.js`에도 넣음 |

감수한 단점: 앱이 갑자기 죽으면 큐에 남은 기록(보통 1초 안쪽 분량)을 잃는다. 인덱스 두 개만큼 쓰기가 조금 무거워진다 (재지 않음).

## 관리자 화면: 대기열 다시 보기 (A-04 실시간 현황 아래 카드)

```
GET /api/v1/admin/queue-log/runs/{runId}   (VIEWER)  최근 진입 2만 건, 배열 한 줄씩, 시각은 첫 진입 기준 ms
  → frontend/src/admin/queueReplay.js       시각 t에 줄에 있던 사람(진입 ≤ t < 끝)을 Redis와 같은 규칙(진입 + 패널티, 같으면 번호표)으로 정렬
  → QueueReplay.jsx                         그래프·재생 버튼·배속·숫자 6개·줄 그림·점수대별 표
```

- **영상처럼 본다**: 재생·멈춤, 처음·끝, 5초 앞뒤(←/→), 0.1~120배속(기본은 전체가 약 1분에 끝나는 배속), 위 그래프를 누르거나 끌어 원하는 시각으로
- **줄 그림**: 점 하나가 한 사람, 왼쪽이 맨 앞. 점마다 같은 DOM이라 앞사람이 입장하면 한 칸씩 미끄러져 당겨지고, 패널티가 있는 사람(노랑·빨강)은 나중에 온 사람보다도 뒤에 남는 게 보인다. 앞 300명만 그리고 나머지는 "뒤에 N명 더"
- **표**: 위험 점수대(0~29 / 30~69 / 70 이상)별 진입 수, 진입 때 평균 밀린 칸(`adjusted_rank − initial_rank`), 평균 대기(입장한 사람)
- 서버는 원자료만 주고 계산은 화면이 한다: 시각을 옮길 때마다 서버에 묻지 않아도 돼서 끌어도 바로 바뀐다. 2만 건 기준 한 프레임 계산 수 ms
- 끝 시각: 입장 = `admitted_at`, 이탈 = `left_at`(12-02 이전 기록은 없어서 진입 1초 뒤로 봄), 시간 초과 = 진입 + `queue.entry_ttl_sec`, 아직 대기 = 끝까지

## 어떻게 쓰나 (MongoDB 직접)

```js
// 순번 조정 검증: 위험 점수별로 얼마나 밀렸나
db.queue_log.aggregate([
  { $match: { run_id: 9001, left_reason: { $ne: 'REJECTED_DUPLICATE' } } },
  { $group: { _id: { $floor: { $divide: ['$risk_score', 10] } },
              n: { $sum: 1 }, pushed: { $avg: { $subtract: ['$adjusted_rank', '$initial_rank'] } } } },
  { $sort: { _id: 1 } }])

// 실제 대기 시간
db.queue_log.find({ run_id: 9001, left_reason: 'ADMITTED' },
  { wait_ms: { $subtract: ['$admitted_at', '$entered_at'] }, adjusted_rank: 1 })
```

- 끄기: `jejari.queue.log.mongo-enabled=false` → 예전처럼 로그 출력만 (`LoggingQueueLogSink`)
- TIMEOUT 주기: `jejari.queue.log.timeout-interval` (기본 5m)

## 남은 것

- `session_id`는 아직 비어 있음 (로그인 세션을 대기열까지 넘기지 않음)
- 예상 대기 시간(`estimatedWaitSec`)은 저장하지 않음. 실제 대기와 비교하려면 진입 문서에 함께 넣어야 함
