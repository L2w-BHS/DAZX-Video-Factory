@echo off
setlocal
cd /d "%~dp0"
title Video Studio

echo.
echo  VIDEO STUDIO
echo  -------------------------------
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found.
    echo Install Node.js 20 or newer, then run this file again.
    pause
    exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
    echo FFmpeg was not found.
    echo Install FFmpeg and add its bin folder to PATH.
    pause
    exit /b 1
)

where ffprobe >nul 2>nul
if errorlevel 1 (
    echo FFprobe was not found.
    echo Install FFmpeg with FFprobe and add its bin folder to PATH.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo First launch: installing required packages...
    call npm.cmd install
    if errorlevel 1 (
        echo.
        echo Could not install packages.
        pause
        exit /b 1
    )
)

echo Opening the video studio...
start "" cmd /c "timeout /t 3 /nobreak >nul && start http://localhost:3001"
echo.
echo Keep this window open while you use the app.
echo To stop the app, press Ctrl+C in this window.
echo.

call npm.cmd start
if errorlevel 1 (
    echo.
    echo The app could not be started. Check the message above.
    pause
)
endlocal
