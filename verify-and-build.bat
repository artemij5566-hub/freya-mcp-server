@echo off
chcp 65001 >nul
setlocal EnableExtensions
title Freya MCP Server - Verify and Build
cd /d "%~dp0"

where node >nul 2>&1 || (
  echo [ERROR] Node.js 22+ not found in PATH.
  pause
  exit /b 1
)

if not exist "node_modules\.bin\tsc.cmd" (
  echo [SETUP] Installing dependencies...
  call npm install
  if errorlevel 1 goto :fatal
)

echo [VERIFY] Typecheck, isolated tests, lint, native addon and production build...
call npm run check
if errorlevel 1 goto :fatal

echo.
echo [OK] Verification and production build completed.
exit /b 0

:fatal
echo.
echo [FATAL] Verification or build failed. Read the errors above.
pause
exit /b 1
