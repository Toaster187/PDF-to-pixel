@echo off
cd /d "%~dp0"
title PDF / PIXEL
where npm >nul 2>nul
if %errorlevel%==0 (
  if not exist node_modules (
    echo Installiere Abhaengigkeiten ...
    call npm install --no-audit --no-fund
  )
  echo Starte PDF / PIXEL auf http://localhost:1420/
  start "" http://localhost:1420/
  call npm run desktop:web:dev
) else (
  echo Node.js nicht gefunden - starte die fertig gebaute Version.
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\serve-dist.ps1"
)
pause
