@echo off
rem PixelPress command line. Run "pixelpress --help" for the options.
setlocal
set "PP_CP="
for /f "tokens=2 delims=:." %%a in ('"%SystemRoot%\System32\chcp.com" 2^>nul') do for /f "tokens=1" %%b in ("%%a") do set "PP_CP=%%b"
if defined PP_CP if not "%PP_CP%"=="65001" "%SystemRoot%\System32\chcp.com" 65001 >nul 2>&1
set "PP_TMP=%TEMP%"
if not defined PP_TMP set "PP_TMP=%TMP%"
if not defined PP_TMP set "PP_TMP=%~dp0"
set "PP_EXIT_FILE=%PP_TMP%\pixelpress-exit-%RANDOM%-%RANDOM%-%RANDOM%.txt"
if exist "%PP_EXIT_FILE%" del "%PP_EXIT_FILE%" >nul 2>&1
"%~dp0PixelPress.exe" --cli %* 2>nul | "%SystemRoot%\System32\findstr.exe" /R "^"
set "PP_CODE=1"
if exist "%PP_EXIT_FILE%" (
  set /p PP_CODE=<"%PP_EXIT_FILE%"
  del "%PP_EXIT_FILE%" >nul 2>&1
)
if defined PP_CP if not "%PP_CP%"=="65001" "%SystemRoot%\System32\chcp.com" %PP_CP% >nul 2>&1
exit /b %PP_CODE%
