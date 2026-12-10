@echo off
rem Double-click this on Windows to install Broker Break, or to repair an install.
rem It runs install.ps1 from this folder. Updates after that are a button in the
rem dashboard: Settings, then Updates.
title Broker Break
if not exist "%~dp0install.ps1" (
  echo This needs the rest of the Broker Break folder. Right-click the zip you downloaded,
  echo choose Extract All, then double-click Install Broker Break in the folder that appears.
  echo.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
pause
