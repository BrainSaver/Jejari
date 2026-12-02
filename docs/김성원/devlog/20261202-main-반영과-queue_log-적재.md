# 2026-12-02 · main 반영, queue_log MongoDB 적재, 번호표 응답 문서화, 밀린 문서 정리

> 작성: 김성원 · 관련: QUE-01~05, 팀 확인 요청 5·6·7번
> 파일 이름: `docs/김성원/devlog/20261202-main-반영과-queue_log-적재.md`

## 한 일

- **main 반영 준비**: main의 58개(ERD v45·v46, 화면 매크로, 위험 점수 즉시 계산 등)를 `SeongWon`에 받아 충돌 없이 합침. `SeongWon`에만 있던 11-30~12-01 커밋 24개를 main에 합치는 것은 아직 (main push 전)
- **queue_log 적재** ([기능 문서](../features/대기열-기록-queue_log.md)): `QueueLogSink`가 로그 출력만 하던 것을 MongoDB에 진입 한 번 = 문서 한 개로 저장. 입장·이탈은 같은 문서를 갱신, 결과 없이 1시간 지나면 TIMEOUT
- **관리자 "대기열 다시 보기" 카드** (A-04 실시간 현황 아래): queue_log를 영상처럼 재생. 그래프를 누르거나 끌어 이동, 재생·멈춤·처음·끝·5초 앞뒤, 0.5~120배속, 시각 t의 줄을 점으로 그림(위험 점수대 색), 점수대별 평균 밀린 칸·대기 표. API `GET /api/v1/admin/queue-log/runs/{runId}`, 재생하려고 이탈 시각 `left_at`도 저장하게 바꿈
- **번호표 응답 문서화**: 기능설계서 4.3에 `QueueStatus` 필드 표·예시, 7장에 연장·`DELETE /queue/me` 추가
- **문서 정리**: 11-30·12-01 개발일지, contribution(11-30 기능 4개·트러블슈팅 7건·길동현 님 연결 행), 팀 확인 요청(5·6·7번 닫음, 21번 새로), 트러블슈팅의 "재측정 예정" 정리

## 어떻게 했나

```
QueueService.enter / QueueAdmitter.admit / QueueService.leave
  → QueueLogSink.record(event)          큐(5만)에 넣고 바로 돌아옴
  → queue-log 스레드: 최대 500건 drain → ORDERED bulk 한 번
       ENTERED, REJECTED_DUPLICATE → insert
       ADMITTED, LEFT              → updateOne {run_id, member_id, left_reason: null}
  → 5분마다 updateMany {left_reason: null, entered_at < 지금 − entry_ttl} → TIMEOUT
```

- 빈 등록은 `QueueLogConfig`(`jejari.queue.log.mongo-enabled`, 기본 켬). `QueueConfig`는 원래대로 "첫 번째 `QueueLogSink`, 없으면 로그 출력"을 쓴다
- 테스트용 `RecordingSink`에 `@Order(HIGHEST_PRECEDENCE)`를 붙여 통합 테스트에서는 계속 그것이 골라지게 함

## 왜 이렇게 했나

- **Kafka를 거치지 않음**: DB설계서는 "행동 로그와 같은 경로"였지만, 이 기록은 위험 점수 계산에 쓰지 않는 분석용이라 잃어도 판매에 영향이 없다. 로그인 기록과 같은 비동기 직접 저장이 더 단순하다. 대가는 앱이 갑자기 죽을 때 큐에 남은 기록 손실 → 팀 확인 요청 6번에 적음
- **스레드 하나로 순서대로**: 여러 스레드로 쓰면 입장(update)이 진입(insert)보다 먼저 가서 아무것도 못 바꿀 수 있다
- **인덱스 2개 추가**: 갱신이 운행 전체를 훑지 않게. ERD 비고 수정은 강동균 님 담당이라 팀 확인 요청 21번으로 부탁하고, 코드는 기동할 때 인덱스를 만든다 (운영 DB는 `mongo-init.js`가 처음 한 번만 돌기 때문)

## 막힌 점과 해결

- 이 컨테이너는 로케일이 UTF-8이 아니라 한글 테스트 클래스 이름에서 `compileTestJava`가 실패 → `LC_ALL=C.UTF-8` (11-16 트러블슈팅과 같은 원인)

## 수치

- 대기열 다시 보기: 화면 계산 단위 테스트 8개(`queueReplay.test.js`), 조회 MongoDB 통합 테스트 1개 추가. 가짜 1,500명(3분, 초당 12명 입장)으로 PC·390px 화면 확인 — 5배속 1.5초 재생에 7초 진행, 390px 가로 넘침 없음

- 단위 테스트 전체 823개 통과 (새 5개 포함), 대기열 Redis 통합 테스트 206개 통과, `MongoQueueLogSinkInfraTest` 8개 통과 (MongoDB 8.0·Redis 7.4 컨테이너)
- Mongo가 응답하지 않아도 기록 요청 1,000건이 500ms 안에 돌아옴 (단위 테스트 단언)

## 배운 점

- 처음 만든 화면에서 "평균 밀린 칸"이 음수로 나왔다. 화면이 틀린 게 아니라 확인용 가짜 데이터가 `initial_rank`를 잘못 계산하고 있었다 (`enter.lua`는 "점수 ≤ 지금"인 인원 + 1). 가짜 데이터도 실제 규칙을 보고 만들어야 한다

- "설계서대로"가 늘 맞는 건 아니다. 같은 목적을 더 단순하게 이룰 수 있으면 바꾸되, 다른 점과 대가를 문서에 남기고 확인을 받는다

## 다음 할 일

- [ ] `SeongWon`을 main에 합치기
- [ ] 팀 확인 요청 21번(queue_log 인덱스 ERD 반영) 답 받기
- [ ] 공용 서버에서 대기열 부하를 한 번 돌려 queue_log로 순번 조정 검증 수치 뽑기 (발표 자료용)
- [ ] 진입 문서에 예상 대기 시간도 넣을지 결정 (실제 대기와 비교용)
