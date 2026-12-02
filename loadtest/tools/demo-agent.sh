#!/usr/bin/env sh
# 빅데이터 시연 실행기 켜기 (Mac/Linux). Windows는 demo-agent.cmd 더블클릭.
#   sh loadtest/tools/demo-agent.sh      끄기는 관리자 화면 [실행기 끄기]
# 필요한 것: Node, k6 또는 Docker. 안내 docs/강동균/features/빅데이터-시연-실행기.md
cd "$(dirname "$0")/../.." || exit 1
command -v node >/dev/null 2>&1 || { echo "[실행기] Node.js가 없어요 (https://nodejs.org)"; exit 1; }
if curl -fsS -m 2 http://127.0.0.1:8097/status >/dev/null 2>&1; then echo "[실행기] 이미 켜져 있어요"; exit 0; fi
mkdir -p loadtest/results
nohup node loadtest/tools/demo-agent.js > loadtest/results/demo-agent.log 2> loadtest/results/demo-agent.err.log &
sleep 2
if curl -fsS -m 2 http://127.0.0.1:8097/status >/dev/null 2>&1; then cat loadtest/results/demo-agent.log; echo "[실행기] 켜졌어요"; else echo "[실행기] 켜지지 않았어요:"; cat loadtest/results/demo-agent.err.log; exit 1; fi
