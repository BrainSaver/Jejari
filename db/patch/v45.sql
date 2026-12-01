-- ERD v44 → v45 델타. 이미 데이터가 들어 있는 Oracle(로컬·공용 서버)에 v45 변경만 더합니다.
-- 새로 만드는 Oracle은 이 파일이 필요 없습니다 (jejari-erd.ddl.sql에 이미 들어 있음).
--
-- 사람 손으로 불가능한 단계 속도를 그 자리에서 막기 (강동균 2026-12-01, concurrency.md §2.1-0b·§7.5-9)
--   app_policy risk.rule.instant_step_window_sec 3600 — 명의별 "1초 미만 단계" 횟수를 들고 있는 시간(초)
--   코드 기본값과 같아서 넣기 전후 동작은 같습니다. 넣으면 관리자 화면(운영 설정)에서 바꿀 수 있게 됩니다.
--   Redis 키 risk:seatview·risk:fast는 앱이 만들고 TTL로 사라지므로 서버 명령이 없습니다.
--
-- 다시 실행해도 안전합니다 (이미 있는 설정 값은 건너뜀).
--
-- 실행:
--   PW=$(grep '^ORACLE_APP_PASSWORD=' .env | cut -d= -f2)
--   docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle \
--     bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" < db/patch/v45.sql

SET SQLBLANKLINES ON
SET DEFINE OFF

MERGE INTO app_policy t
USING (
  SELECT 'risk.rule.instant_step_window_sec' k, '3600' v, '사람 손으로 불가능한 단계 속도를 그 자리에서 셀 때 명의별 횟수를 들고 있는 시간(초, 60~86400). 기준은 risk.rule.inhuman_step_ms·inhuman_step.t1' d FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, 'NUMBER', s.d);

COMMIT;

SELECT policy_key || ' = ' || policy_value FROM app_policy WHERE policy_key = 'risk.rule.instant_step_window_sec';
