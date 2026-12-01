# ERD 반영 요청: 결제 전 캡챠 (강동균 님께)

요청: 길동현 (2026-12-01) · 관련: [결제-캡챠.md](결제-캡챠.md), `docs/concurrency.md` §7.5-8, 테스트 T50·T51

테이블·컬럼 변경은 없고, **설정 행 1개 + Redis 키 2개**입니다. ERD v44 패치와 `db/patch/v44.sql`로 넣어 주시면 됩니다 (번호는 그 사이 다른 패치가 있으면 다음 번호로).

## 1. app_policy 예시 행 (`samples+`)

| policy_key | policy_value | value_type | description |
|---|---|---|---|
| `payment.captcha_enabled` | `N` | `STRING` | Y면 결제 전 캡챠(Cloudflare Turnstile) 사용, N이면 끔. .env에 Turnstile 키가 있어야 실제로 켜짐 (concurrency.md §7.5-8) |

- 관리자 운영 설정(A-07)에서 켜고 끄는 값입니다. 앱은 1초 캐시로 읽고, 관리자 API는 `Y`/`N`만 받습니다 (`PaymentCaptcha.allowedValues`).
- 기본을 `N`으로 둔 이유: 공용 서버에 키를 넣기 전에 패치가 먼저 들어가도 동작이 바뀌지 않게. 행이 없으면 앱은 `.env`의 `JEJARI_CAPTCHA_ENABLED`를 따르므로 패치 전에도 문제없습니다.
- 로컬 DB에는 이미 같은 행을 `Y`로 넣어 두었습니다 (`MERGE … WHEN NOT MATCHED`라 패치를 다시 돌려도 그대로).

`db/patch/v44.sql`에 들어갈 부분 (v37 형식 그대로):

```sql
MERGE INTO app_policy t
USING (
  SELECT 'payment.captcha_enabled' k, 'N' v, 'STRING' vt,
         'Y면 결제 전 캡챠(Cloudflare Turnstile) 사용, N이면 끔. .env에 Turnstile 키가 있어야 실제로 켜짐 (concurrency.md §7.5-8)' d
    FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, s.vt, s.d);
COMMIT;
```

## 2. redis_keys 예시 행

| 키 | 형 | TTL | 쓰는 곳 |
|---|---|---|---|
| `captcha:fail:{memberId}:{reservationId}` | STRING (INCR) | 1시간 | 같은 예약의 캡챠 실패 횟수. 3번째면 좌석 반환 (§7.5-8) |
| `captcha:pending` | ZSET (멤버 `{memberId}:{reservationId}`, 점수 = 풀어야 하는 시각 epoch ms) | 없음 (통과·반환·스위퍼가 ZREM, 끄면 DEL) | 캡챠를 처음 요구한 뒤 2분 안에 안 풀면 좌석 반환 (§7.5-8) |

- 클러스터로 바꿀 때: `captcha:pending`은 키 하나라 해시 태그가 필요 없습니다. Lua 다중 키도 쓰지 않습니다.
