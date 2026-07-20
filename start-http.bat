@echo off
chcp 65001 >nul
title Freya MCP Server - HTTP Mode
cd /d "%~dp0"

echo ============================================
echo   Freya MCP Server v2.9.1
echo   HTTP mode
echo ============================================
echo.

where node >nul 2>&1 || (
  echo [ERROR] Node.js 22+ not found in PATH.
  pause
  exit /b 1
)

set PORT=3000
set HOST=127.0.0.1
set NGROK_TOKEN=
set NGROK_DOMAIN=

echo Change settings or press Enter for defaults:
echo.
set /p PORT=Port [%PORT%]: 
set /p HOST=Host [%HOST%]: 
set /p NGROK_TOKEN=ngrok token (leave empty to skip): 
if not "%NGROK_TOKEN%"=="" (
  set /p NGROK_DOMAIN=ngrok domain (optional): 
)
echo.

if exist "dist\index.v2.js" (
  echo [START] Production build
  set "NGROK_TOKEN=%NGROK_TOKEN%" set "NGROK_DOMAIN=%NGROK_DOMAIN%" set "PORT=%PORT%" set "HOST=%HOST%" node --enable-source-maps dist\index.v2.js --http
) else (
  echo [START] Dev mode (tsx)
  if exist "node_modules\.bin\tsx.cmd" (
    set "NGROK_TOKEN=%NGROK_TOKEN%" set "NGROK_DOMAIN=%NGROK_DOMAIN%" set "PORT=%PORT%" set "HOST=%HOST%" call node_modules\.bin\tsx.cmd src\index.v2.ts --http
  ) else (
    echo [SETUP] Installing dependencies...
    call npm install --no-audit --no-fund
    if errorlevel 1 goto :fatal
    set "NGROK_TOKEN=%NGROK_TOKEN%" set "NGROK_DOMAIN=%NGROK_DOMAIN%" set "PORT=%PORT%" set "HOST=%HOST%" call node_modules\.bin\tsx.cmd src\index.v2.ts --http
  )
)
goto :eof

:fatal
echo [FATAL] Something went wrong. Check server.err.log.
pause
exit /b 1
