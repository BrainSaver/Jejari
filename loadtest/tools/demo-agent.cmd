@echo off
rem 빅데이터 시연 실행기를 창 없이 뒤에서 켠다 (더블클릭). 끄기는 관리자 화면 [실행기 끄기].
rem 기록은 loadtest\results\demo-agent.log
chcp 65001 >nul
cd /d "%~dp0..\.."
if not exist loadtest\results mkdir loadtest\results
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath node -ArgumentList 'loadtest/tools/demo-agent.js' -RedirectStandardOutput 'loadtest/results/demo-agent.log' -RedirectStandardError 'loadtest/results/demo-agent.err.log'"
