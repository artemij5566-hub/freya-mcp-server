@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
title Freya MCP Server v2.9.1
cd /d "%~dp0"
if not defined PORT set "PORT=3000"

echo ===========================================================
echo  FREYA MCP SERVER v2.9.1
echo  Universal MCP server
echo ===========================================================

where node >nul 2>&1 || (
  echo [ERROR] Node.js 22+ not found in PATH.
  pause
  exit /b 1
)

if exist "dist\index.v2.js" (
  set "RUN_MODE=prod"
  echo [MODE] PROD - node dist\index.v2.js --http
) else (
  set "RUN_MODE=dev"
  echo [MODE] DEV - tsx src\index.v2.ts --http
)

rem Kill leftover tunnel agents and the process holding this server port.
echo [CLEANUP] Killing old ngrok agents...
taskkill /IM ngrok.exe /F >nul 2>&1
for /f "tokens=5" %%A in ('netstat -ano ^| findstr /R /C:"0.0.0.0:%PORT% .*LISTENING" /C:"127.0.0.1:%PORT% .*LISTENING"') do (
  taskkill /PID %%A /T /F >nul 2>&1 && echo [CLEANUP] Killed PID %%A on port %PORT%
)

rem Load the tunnel token for the startup warning. dotenv loads the rest in Node.
if exist ".env" for /f "usebackq delims=" %%L in (`findstr /R "^NGROK_TOKEN=" .env 2^>nul`) do set "%%L"
set "NGROK_MISSING=0"
if not defined NGROK_TOKEN (
  set "NGROK_MISSING=1"
) else (
  echo !NGROK_TOKEN! | findstr /i "REPLACE_ME" >nul && set "NGROK_MISSING=1"
)
if "!NGROK_MISSING!"=="1" (
  echo [WARNING] NGROK_TOKEN is missing. Local MCP will start, remote access will not be available.
)

echo.
echo  MCP endpoint: ngrok URL + /mcp (if configured)
echo.

set "CRASHES=0"
set "DELAY=2"

:run
echo [START] Server starting...
if /i "!RUN_MODE!"=="prod" (
  node --enable-source-maps dist\index.v2.js --http
) else (
  if exist "node_modules\.bin\tsx.cmd" (
    call node_modules\.bin\tsx.cmd src\index.v2.ts --http
  ) else (
    echo [SETUP] Installing dependencies...
    call npm install --no-audit --no-fund
    if errorlevel 1 goto :crashloop
    call node_modules\.bin\tsx.cmd src\index.v2.ts --http
  )
)
set "CODE=!errorlevel!"
if "!CODE!"=="0" (
  echo [EXIT] Freya stopped normally.
  goto :eof
)

set /a CRASHES+=1
echo [CRASH] Freya exited with code !CODE! (attempt !CRASHES!/8).
if !CRASHES! GEQ 8 goto :crashloop
echo [RESTART] Retrying in !DELAY! seconds...
%SystemRoot%\System32\timeout.exe /t !DELAY! /nobreak >nul
if !DELAY! LSS 30 set /a DELAY*=2
if !DELAY! GTR 30 set "DELAY=30"
goto :run

:crashloop
echo.
echo [FATAL] Freya crash loop. Check server.err.log.
pause
exit /b !CODE!
