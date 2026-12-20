@echo off
setlocal
echo ===========================================
echo STOPPING INSTAGRAM AUTOMATION DASHBOARD
echo ===========================================
echo Stopping active dashboard / worker processes on this machine...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and ($_.CommandLine -match 'dist[\\/]dashboard[\\/]standalone\.js' -or $_.CommandLine -match 'worker-runner\.(js|ts)') } | ForEach-Object { Write-Host ('Stopping PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo Done!
pause
