@echo off
chcp 65001 >nul
cd /d "%~dp0app"
echo === TiKu NSIS build ===
echo.
call npm run bundle
echo.
echo === done, press any key to close ===
pause >nul
