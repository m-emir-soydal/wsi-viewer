@echo off
rem Start the WSI Viewer: create a virtual environment on first run, then start the server.
cd /d "%~dp0"
title WSI Viewer
where python >nul 2>&1
if errorlevel 1 (
  echo Python was not found. Install it from python.org and tick "Add python.exe to PATH".
  pause
  exit /b 1
)
if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment and installing packages...
  python -m venv .venv || goto :fail
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto :fail
)
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:5000/"
".venv\Scripts\python.exe" app.py
pause
exit /b 0
:fail
echo Installing packages failed. Check your internet connection and try again.
pause
exit /b 1
