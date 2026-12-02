#!/usr/bin/env bash
# 대회 사람 참가자의 화면 녹화(마우스·클릭 기록) 내보내기 — 공용 서버에서, 저장소 폴더(compose.yaml 있는 곳)에서 실행. 읽기 전용
#
#   git fetch origin DongGyun && git show origin/DongGyun:loadtest/tools/export-human-replays.sh | bash > /tmp/human-replays.jsonl
#
# 하는 일 (아무것도 고치거나 지우지 않음)
#   1) Oracle member에서 대회 사람 참가자 계정(lt{태그}.human.…@loadtest.example.com)의 member_id만 읽음
#   2) MongoDB replay_session·replay_event에서 그 계정들의 녹화 이벤트를 읽어 한 줄에 세션 하나(JSON)로 표준 출력
#      입력값은 원래 저장하지 않음(길이만) — 여기서도 마우스 위치·클릭·스크롤·화면 정보만 꺼냄
# 쓰는 곳: 빅데이터 시연에서 k6 "사람 역할" 계정이 실제 사람 마우스 기록을 재생 (강동균, 12-02). 다 쓰면 받은 파일은 지운다
set -euo pipefail
env_of() { grep "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'; }
[[ -f compose.yaml && -f .env ]] || { echo "저장소 폴더(compose.yaml·.env 있는 곳)에서 실행하세요" >&2; exit 2; }
PW=$(env_of ORACLE_APP_PASSWORD)
MU=$(env_of MONGO_ROOT_USER)
MP=$(env_of MONGO_ROOT_PASSWORD)
MAX="${MAX_SESSIONS:-80}"

echo "1/2 사람 참가자 계정 찾는 중 (Oracle)" >&2
IDS=$(printf "set heading off feedback off pages 0 lines 200\nSELECT member_id FROM member WHERE email LIKE 'lt%%.human.%%@loadtest.example.com';\nexit\n" \
  | docker compose exec -T -e NLS_LANG=AMERICAN_AMERICA.AL32UTF8 oracle bash -lc "sqlplus -S -L jejari/$PW@localhost:1521/FREEPDB1" \
  | grep -E '^[[:space:]]*[0-9]+[[:space:]]*$' | tr -d ' \r' | paste -sd, -)
[[ -n "$IDS" ]] || { echo "사람 참가자 계정이 없어요 (email LIKE lt%.human.%)" >&2; exit 1; }
echo "   계정 $(tr ',' '\n' <<<"$IDS" | wc -l)개" >&2

echo "2/2 녹화 읽는 중 (MongoDB, 이벤트 많은 세션부터 최대 ${MAX}개)" >&2
docker compose exec -T -e IDS="$IDS" -e MAX="$MAX" mongo mongosh --quiet -u "$MU" -p "$MP" --authenticationDatabase admin jejari --eval '
const ids = process.env.IDS.split(",").filter(Boolean).map(Number);
const ss = db.replay_session.find({ member_id: { $in: ids } }, { session_id: 1, event_count: 1 })
  .sort({ event_count: -1 }).limit(Number(process.env.MAX)).toArray();
for (const s of ss) {
  const ev = db.replay_event.find({ session_id: s.session_id },
    { _id: 0, type: 1, t_offset_ms: 1, x: 1, y: 1, screen: 1, target: 1, pointer: 1, label: 1, path: 1 })
    .sort({ seq: 1 }).toArray();
  if (ev.length) print(JSON.stringify({ events: ev }));
}'
echo "끝" >&2
