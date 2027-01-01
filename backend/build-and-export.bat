@echo off
REM Build and export the star-ssh sync backend Docker image.
REM Usage: build-and-export.bat [clean]

setlocal EnableExtensions DisableDelayedExpansion
set "BACKEND_DIR=%~dp0"
set "BACKEND_DIR=%BACKEND_DIR:~0,-1%"
set "TAR_FILE=%BACKEND_DIR%\star-ssh-sync-backend.tar"
set "DOCKER_BUILDKIT=1"
set "IMAGE_REF="

if /i "%~1"=="help" goto usage
if "%~1"=="?" goto usage
if "%~1"=="/?" goto usage
if "%~1"=="-h" goto usage
if "%~1"=="--help" goto usage

for /f "tokens=2" %%I in ('findstr /R /C:"^[ ]*image:[ ]*star-ssh-sync-backend:" "%BACKEND_DIR%\docker-compose.yml"') do set "IMAGE_REF=%%I"
if not defined IMAGE_REF (
    echo Unable to read the backend image reference from backend\docker-compose.yml.
    exit /b 1
)

echo [1/3] Checking Docker...
docker version >nul 2>nul
if errorlevel 1 goto docker_failed

set "BUILD_ARGS="
if /i "%~1"=="clean" set "BUILD_ARGS=--no-cache"

echo [2/3] Building the Rust backend Docker image...
docker build %BUILD_ARGS% --target runner -f "%BACKEND_DIR%\Dockerfile" -t "%IMAGE_REF%" "%BACKEND_DIR%"
if errorlevel 1 goto build_failed

echo [3/3] Exporting the backend image...
docker save -o "%TAR_FILE%.tmp" "%IMAGE_REF%"
if errorlevel 1 goto export_failed
move /y "%TAR_FILE%.tmp" "%TAR_FILE%" >nul
if errorlevel 1 goto export_failed

echo.
echo Backend image: %TAR_FILE%
echo Backend compose: backend\docker-compose.yml
echo Start the backend: cd backend ^&^& docker compose up -d
exit /b 0

:docker_failed
echo Docker is not available. Please start Docker first.
exit /b 1

:build_failed
echo Backend image build failed.
exit /b 1

:export_failed
echo Backend image export failed.
exit /b 1

:usage
echo Usage: build-and-export.bat [clean]
echo Builds and exports star-ssh-sync-backend.tar to the backend directory.
exit /b 0
