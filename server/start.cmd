@echo off
setlocal
if "%~1"=="" (
    echo Usage: start.cmd TARGET_IP [--listen IP] [--port PORT]
    exit /b 2
)
set "proxy_venv=%~dp0.venv"
set "proxy_python=%proxy_venv%\Scripts\python.exe"
if not exist "%proxy_python%" (
    where py >nul 2>&1
    if errorlevel 1 (
        python -m venv "%proxy_venv%" || exit /b 1
    ) else (
        py -3 -m venv "%proxy_venv%" || exit /b 1
    )
)
"%proxy_python%" -c "import sys; sys.exit(sys.version_info < (3, 11))"
if errorlevel 1 (
    echo Python 3.11 or newer is required. Recreate server\.venv with a supported Python.
    exit /b 1
)
"%proxy_python%" -m pip install --disable-pip-version-check -r "%~dp0requirements.txt" || exit /b 1
"%proxy_python%" "%~dp0proxy.py" %*
exit /b %errorlevel%
