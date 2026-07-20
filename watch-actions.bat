@echo off
title Freya MCP - Actions Log
cd /d "%~dp0"
echo [Freya] Watching agent actions...
echo   File: actions.log
echo   Ctrl+C to stop
echo ====================================
powershell -NoProfile -Command "Get-Content actions.log -Wait -Tail 40"
