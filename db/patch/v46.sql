-- ERD v45 → v46 델타. 이미 데이터가 들어 있는 Oracle(로컬·공용 서버)에 v46 변경만 더합니다.
-- 새로 만드는 Oracle은 이 파일이 필요 없습니다 (jejari-erd.ddl.sql에 이미 들어 있음).
--
-- 발표 시연 버튼 스위치 (강동균 2026-12-02, 팀장 요청)
--   app_policy demo.macro_button = N (STRING, Y/N). 관리자 운영 설정(A-07)에서 켜고 끕니다.
--   Y면 사용자 화면 도우미 줄의 [매크로 바로 실행]이 모든 방문자에게 보입니다 (com.jejari.demo.DemoSwitch).
--   행이 없으면 끈 것과 같습니다 (패치 전에도 문제없음).
--
-- 다시 실행해도 안전합니다 (이미 있는 값은 건너뜀).
--
-- 실행:
--   PW=$(grep '^ORACLE_APP_PASSWORD=' .env | cut -d= -f2)
--   docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle \
--     bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" < db/patch/v46.sql

SET SQLBLANKLINES ON
SET DEFINE OFF

MERGE INTO app_policy t
USING (
  SELECT 'demo.macro_button' k, 'N' v, 'STRING' vt,
         'Y면 사용자 화면의 [매크로 바로 실행] 버튼이 모든 방문자에게 보임(발표·리허설 동안만), N이면 ?demo=1로 연 브라우저만' d
    FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, s.vt, s.d);

COMMIT;
