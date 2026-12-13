@echo off
REM ============================================================
REM  AUTOARRANQUE PRO - sobrevive reinicios de Windows Update
REM  Crea una TAREA PROGRAMADA que corre arranca-todo.cmd al
REM  PRENDER la PC, SIN esperar a que alguien inicie sesion.
REM  (El autoarranque viejo de la carpeta Inicio solo corria
REM   despues del login - por eso las actualizaciones lo mataban.)
REM
REM  Corre esto UNA vez EN LA PC DE LA OFICINA, como el usuario
REM  que ya corre el tracker. Te va a pedir TU password de
REM  Windows (lo necesita la tarea para correr sin sesion).
REM ============================================================
title Instalar auto-arranque PRO
cd /d "%~dp0"

echo.
echo  Creando tarea programada "MilestoneTXOS"...
echo  (Cuando pida password, escribe el password de Windows
echo   de ESTA cuenta: %USERDOMAIN%\%USERNAME%)
echo.

schtasks /create /f /tn "MilestoneTXOS" ^
  /tr "\"%~dp0arranca-todo.cmd\"" ^
  /sc onstart /delay 0001:00 ^
  /ru "%USERDOMAIN%\%USERNAME%" /rp ^
  /rl highest

if errorlevel 1 (
  echo.
  echo  [X] No se pudo crear la tarea. Corre esta ventana como
  echo      ADMINISTRADOR (clic derecho - Ejecutar como administrador)
  echo      y vuelve a intentar.
  pause
  exit /b 1
)

echo.
echo  Listo. Ahora el tracker, el proxy y ngrok arrancan solos
echo  1 minuto despues de prender la PC, AUNQUE NADIE INICIE SESION.
echo  (El acceso directo viejo de la carpeta Inicio puede quedarse;
echo   arranca-todo no duplica nada grave, pero si quieres lo borras:
echo   %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MilestoneTracker.lnk)
echo.
echo  Prueba rapida sin reiniciar:  schtasks /run /tn "MilestoneTXOS"
echo.
pause
