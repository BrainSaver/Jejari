-- ERD v46 → v47 델타. 이미 데이터가 들어 있는 Oracle(로컬·공용 서버)에 v47 변경만 더합니다.
-- 새로 만드는 Oracle은 이 파일이 필요 없습니다 (jejari-erd.ddl.sql에 이미 들어 있음).
--
-- 대기열 기록·토큰 연장 (김성원 요청 2026-12-02, 강동균 반영)
--   Oracle 테이블 구조는 바뀌지 않습니다. app_policy 행 1개만 더합니다.
--   app_policy queue.pass_extend_sec = 300 (NUMBER, 60~1800): 입장 토큰(좌석 고르는 시간) 1회 연장 길이.
--     행이 없어도 코드 기본값 300으로 동작합니다 (PolicyProvider). 행이 생기면 관리자 운영 설정(A-07)에서 바꿀 수 있습니다.
--   나머지 v47 변경은 Oracle 밖이라 이 파일에 없습니다:
--     MongoDB queue_log.left_at · 인덱스 ix_run_member·ix_open_entered → 앱이 기동할 때 만듦 (MongoQueueLogSink.ensureIndexes)
--     Redis queue:runs · queue:passext:{runId}:{memberId} → 문서 반영뿐 (코드가 이미 씀)
--
-- 다시 실행해도 안전합니다 (이미 있는 값은 건너뜀).
--
-- 실행:
--   PW=$(grep '^ORACLE_APP_PASSWORD=' .env | cut -d= -f2)
--   docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle \
--     bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" < db/patch/v47.sql

SET SQLBLANKLINES ON
SET DEFINE OFF

MERGE INTO app_policy t
USING (
  SELECT 'queue.pass_extend_sec' k, '300' v, 'NUMBER' vt,
         '입장 토큰(좌석 고르는 시간) 1회 연장 길이(초, 60~1800)' d
    FROM dual
) s ON (t.policy_key = s.k)
WHEN NOT MATCHED THEN
  INSERT (policy_key, policy_value, version, value_type, description) VALUES (s.k, s.v, 1, s.vt, s.d);

COMMIT;
