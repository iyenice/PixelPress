@echo off
rem PixelPress command line. Run "pixelpress --help" for the options.
setlocal
set "PP_CP="
for /f "tokens=2 delims=:." %%a in ('"%SystemRoot%\System32\chcp.com" 2^>nul') do for /f "tokens=1" %%b in ("%%a") do set "PP_CP=%%b"
if defined PP_CP if not "%PP_CP%"=="65001" "%SystemRoot%\System32\chcp.com" 65001 >nul 2>&1
set "PP_CODE=1"
if not exist "%~dp0PixelPress.exe" (
  >&2 echo PixelPress error: "%~dp0PixelPress.exe" not found.
  goto :cleanup
)
rem Portable: the two small status files go into the app's own data\temp folder; the Windows
rem temp folder is used only if that folder cannot be created (read-only location).
set "PP_TMP=%~dp0data\temp"
if not exist "%PP_TMP%\" mkdir "%PP_TMP%" >nul 2>&1
if not exist "%PP_TMP%\" set "PP_TMP=%TEMP%"
if not defined PP_TMP set "PP_TMP=%TMP%"
set "PP_EXIT_FILE=%PP_TMP%\pp-exit-%RANDOM%-%RANDOM%-%RANDOM%.txt"
set "PP_ERR_FILE=%PP_TMP%\pp-err-%RANDOM%-%RANDOM%-%RANDOM%.txt"
if exist "%PP_EXIT_FILE%" del "%PP_EXIT_FILE%" >nul 2>&1
if exist "%PP_ERR_FILE%" del "%PP_ERR_FILE%" >nul 2>&1
"%~dp0PixelPress.exe" --cli %* 2>"%PP_ERR_FILE%" | "%SystemRoot%\System32\findstr.exe" /R "^"
if exist "%PP_EXIT_FILE%" (
  set /p PP_CODE=<"%PP_EXIT_FILE%"
  del "%PP_EXIT_FILE%" >nul 2>&1
) else (
  if exist "%PP_ERR_FILE%" (
    for %%F in ("%PP_ERR_FILE%") do (
      if %%~zF GTR 0 (
        >&2 echo PixelPress failed before starting CLI:
        >&2 type "%PP_ERR_FILE%"
      ) else (
        >&2 echo PixelPress exited unexpectedly before starting CLI.
      )
    )
  ) else (
    >&2 echo PixelPress exited unexpectedly before starting CLI.
  )
)
if exist "%PP_ERR_FILE%" del "%PP_ERR_FILE%" >nul 2>&1
:cleanup
if defined PP_CP if not "%PP_CP%"=="65001" "%SystemRoot%\System32\chcp.com" %PP_CP% >nul 2>&1
exit /b %PP_CODE%
