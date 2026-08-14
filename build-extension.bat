@echo off
cls
echo ============================================
echo     PICO UE Helper - Build Extension
echo ============================================
echo.

cd /d "%~dp0"

echo [1/2] Installing dependencies...
call npm install
if %errorlevel% neq 0 (
    echo.
    echo ERROR: npm install failed
    pause
    exit /b 1
)

echo.
echo [2/2] Compiling and packaging VSIX...
call npm run package
if %errorlevel% neq 0 (
    echo.
    echo ERROR: npm run package failed
    pause
    exit /b 1
)

echo.
echo ============================================
echo Build successful! VSIX generated:
echo ============================================
dir /b *.vsix
echo.
echo ============================================
echo Output: %cd%\pico-ue-helper-0.0.1.vsix
echo ============================================
echo.
echo Press any key to exit...
pause > nul
