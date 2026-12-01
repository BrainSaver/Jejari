-- ERD v43 → v44 델타. 이미 데이터가 들어 있는 Oracle(로컬·공용 서버)에 v44 변경만 더합니다.
-- 새로 만드는 Oracle은 이 파일이 필요 없습니다 (jejari-erd.ddl.sql에 이미 들어 있음).
--
-- 결제 전 캡챠 (길동현 요청 2026-12-01, docs/길동현/features/ERD-요청-결제-캡챠.md, concurrency.md §7.5-8)
--   app_policy payment.captcha_enabled = N (STRING, Y/N). 관리자 운영 설정(A-07)에서 켜고 끕니다.
--   기본 N: 공용 서버에 Turnstile 키를 넣기 전에 이 패치가 먼저 들어가도 동작이 바뀌지 않게.
--   행이 없으면 앱은 .env의 JEJARI_CAPTCHA_ENABLED를 따릅니다 (패치 전에도 문제없음).
--   Redis 키 captcha:fail:{memberId}:{reservationId}·captcha:pending은 DB 변경이 없습니다.
--
-- 다시 실행해도 안전합니다 (이미 있는 값은 건너뜀 — 로컬에서 Y로 넣어 둔 행도 그대로).
--
-- 실행:
--   PW=$(grep '^ORACLE_APP_PASSWORD=' .env | cut -d= -f2)
--   docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle \
--     bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" < db/patch/v44.sql

SET SQLBLANKLINES ON
SET DEFINE OFF

MERGE INTO app_policy t
USING (
  SELECT 'payment.captcha_enabled' k, 'N' v, 'STRING' vt,
         'Y면 결제 전 캡챠(Cloudflare Turnstile) 사용, N이면 끔. .env에 Turnstile 키가 있어야 실제로 켜짐 (concurrency.md §7.5-8)' d
    FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, s.vt, s.d);

COMMIT;

SELECT policy_key || ' = ' || policy_value FROM app_policy WHERE policy_key = 'payment.captcha_enabled';
