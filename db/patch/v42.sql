-- ERD v41 → v42 델타. 이미 데이터가 들어 있는 Oracle(로컬·공용 서버)에 v42 변경만 더합니다.
-- 새로 만드는 Oracle은 이 파일이 필요 없습니다 (jejari-erd.ddl.sql에 이미 들어 있음).
--
-- 승객 유형 할인율 (김성원 요청 2026-11-30, 팀 확정 — 코레일 KTX 기준)
--   fare.child_discount_rate  0.5  어린이 50%
--   fare.senior_discount_rate 0.3  경로 30%
--   할인 운임 = 어른 운임 × (1 − 할인율), 100원 미만 버림 (PassengerFares). 관리자 화면 허용 범위 0~0.7
--   코드 기본값과 같아서 넣기 전후 동작은 같습니다. 넣으면 관리자 화면(운영 설정)에서 바꿀 수 있게 됩니다.
--
-- 다시 실행해도 안전합니다 (이미 있는 설정 값은 건너뜀).
--
-- 실행:
--   PW=$(grep '^ORACLE_APP_PASSWORD=' .env | cut -d= -f2)
--   docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle \
--     bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" < db/patch/v42.sql

SET SQLBLANKLINES ON
SET DEFINE OFF

MERGE INTO app_policy t
USING (
  SELECT 'fare.child_discount_rate' k, '0.5' v, '어린이 할인율 (어른 운임에서 뺄 비율, 0~0.7). 할인 운임은 100원 미만 버림. 코레일 KTX 기준 50%' d FROM dual UNION ALL
  SELECT 'fare.senior_discount_rate', '0.3', '경로 할인율 (어른 운임에서 뺄 비율, 0~0.7). 할인 운임은 100원 미만 버림. 코레일 KTX 기준 30%' FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, 'NUMBER', s.d);

COMMIT;

SELECT policy_key || ' = ' || policy_value FROM app_policy WHERE policy_key LIKE 'fare.%discount%' ORDER BY policy_key;
