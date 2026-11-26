@echo off
cd /d "%~dp0"
start "Node Plan" "node_modules\electron\dist\electron.exe" "%~dp0."
