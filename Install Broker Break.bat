@echo off
rem Double-click this on Windows to install Broker Break, or to repair an install.
rem It runs install.ps1 from this folder. Updates after that are a button in the
rem dashboard: Settings, then Updates.
title Broker Break
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
pause
