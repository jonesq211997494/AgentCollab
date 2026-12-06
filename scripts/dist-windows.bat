@echo off
rem Build the AgentCollab Windows installer. See scripts\dist-windows.ps1
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dist-windows.ps1"
echo.
pause
