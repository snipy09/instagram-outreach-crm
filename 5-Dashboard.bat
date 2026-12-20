@echo off
setlocal
cd /d "%~dp0"
echo ===========================================
echo INSTAGRAM AI AUTOPILOT - DASHBOARD
echo ===========================================
echo Dashboard: http://127.0.0.1:3456/
echo ===========================================
call npm run build
if errorlevel 1 goto :error
start "" "http://127.0.0.1:3456/"
node dist\dashboard\standalone.js
pause
exit /b
:error
echo Build failed. See the error above.
pause
exit /b 1
