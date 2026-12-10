@echo off
setlocal DisableDelayedExpansion
set "guide=%~dp0start-apex-work.py"
if not exist "%guide%" (
    echo Right-click the downloaded ZIP, choose Extract All, then run Start-Apex-Work.cmd from the extracted folder.
    pause
    exit /b 1
)
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" "%guide%"
    goto finished
)
if exist "%USERPROFILE%\Apex\.venv\Scripts\python.exe" (
    "%USERPROFILE%\Apex\.venv\Scripts\python.exe" "%guide%"
    goto finished
)
py -3 --version >nul 2>&1
if not errorlevel 1 (
    py -3 "%guide%"
    goto finished
)
python --version >nul 2>&1
if not errorlevel 1 (
    python "%guide%"
    goto finished
)
echo Open Apex.bat in the Apex folder on this PC to set up Python, then open this guide again.
pause
exit /b 1
:finished
set "guide_result=%errorlevel%"
pause
exit /b %guide_result%
