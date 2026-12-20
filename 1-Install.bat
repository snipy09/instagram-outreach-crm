@echo off
setlocal
cd /d "%~dp0"
echo ===========================================
echo INSTAGRAM AI AUTOPILOT - INSTALLATION
echo ===========================================
echo Make sure you have NodeJS installed.
echo Press any key to start installing packages.
pause

npm install
call npx playwright install chromium

echo ===========================================
echo INSTALLATION COMPLETE!
echo Next steps: Run "5-Dashboard.bat", add an account, and use its Log In button.
echo ===========================================
pause
