@echo off
rem VaderGlow test bench — serve web/ on localhost so WebHID has a secure context.
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  echo Serving VaderGlow at http://localhost:8080 — press Ctrl+C to stop.
  node serve.mjs 8080
  goto :eof
)
rem No Node? Fall back to Python if it is really installed.
python -m http.server 8080
