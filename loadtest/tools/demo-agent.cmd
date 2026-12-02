@echo off
rem 빅데이터 시연 실행기를 창 없이 뒤에서 켠다 (더블클릭). 끄기는 관리자 화면 [실행기 끄기].
rem 팀원 누구나: 저장소 + Node + Git for Windows + (k6 또는 Docker Desktop). 안내 docs/강동균/features/빅데이터-시연-실행기.md
rem 기록은 loadtest\results\demo-agent.log
chcp 65001 >nul
cd /d "%~dp0..\.."
if not exist loadtest\results mkdir loadtest\results

where node >nul 2>nul
if errorlevel 1 (
  echo [실행기] Node.js가 없어요. https://nodejs.org 에서 LTS를 설치한 뒤 다시 더블클릭하세요.
  pause
  exit /b 1
)

powershell -NoProfile -Command "try { Invoke-RestMethod -TimeoutSec 2 http://127.0.0.1:8097/status | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
  echo [실행기] 이미 켜져 있어요. 관리자 화면 빅데이터 시연에서 "이 PC 실행기 연결됨"이 보이면 돼요.
  powershell -NoProfile -Command "Start-Sleep 4"
  exit /b 0
)

powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath node -ArgumentList 'loadtest/tools/demo-agent.js' -RedirectStandardOutput 'loadtest/results/demo-agent.log' -RedirectStandardError 'loadtest/results/demo-agent.err.log'"

rem 3초 안에 떴는지 확인. 안 떴으면 이유를 보여 준다
powershell -NoProfile -Command "for ($i=0; $i -lt 6; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-RestMethod -TimeoutSec 2 http://127.0.0.1:8097/status | Out-Null; exit 0 } catch {} }; exit 1"
if errorlevel 1 (
  echo [실행기] 켜지지 않았어요. 아래 기록을 확인하세요.
  type loadtest\results\demo-agent.err.log 2>nul
  type loadtest\results\demo-agent.log 2>nul
  pause
  exit /b 1
)
type loadtest\results\demo-agent.log
echo [실행기] 켜졌어요. 이 창은 저절로 닫혀요.
powershell -NoProfile -Command "Start-Sleep 3"
