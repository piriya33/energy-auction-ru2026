@echo off
cd /d "%~dp0"
echo ===================================================
echo   THE ENERGY AUCTION - Starting Local Server...
echo   Host Projector: http://localhost:3000/host
echo   Student Mobile: http://localhost:3000
echo ===================================================
node server.js
pause
