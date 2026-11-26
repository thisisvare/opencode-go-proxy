' Lanzador silencioso del supervisor de opencode-go-proxy.
'
' Pensado para el Programador de tareas de Windows: arranca supervisor.mjs con
' wscript (sin ventana de consola) y ESPERA a que termine (True) para que la
' tarea quede en estado "Running" mientras el supervisor vive. Si retornara de
' inmediato, la tarea pasaria a "Ready" y el Programador no sabria que hay un
' proceso vivo detras.
'
' Ojo: esperar NO alcanza para que la politica RestartOnFailure relance la
' tarea cuando el supervisor muere (comprobado en el registro Operational). El
' auto-arranque real lo da el disparador de repeticion cada 1 minuto que
' registra install-autostart.ps1, junto con MultipleInstances=IgnoreNew.
'
' Se puede registrar con install-autostart.ps1. Manualmente:
'   wscript.exe "C:\tools\opencode-go-proxy\start-proxy.vbs"

Option Explicit

Dim shell, fso, scriptDir, supervisor, nodeExe, cmd, exitCode

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
supervisor = fso.BuildPath(scriptDir, "supervisor.mjs")

If Not fso.FileExists(supervisor) Then
  WScript.Quit 1
End If

' node.exe no siempre esta en el PATH de la sesion no interactiva del Programador.
nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(nodeExe) Then
  nodeExe = "node.exe"
End If

cmd = """" & nodeExe & """ """ & supervisor & """ --quiet"

' 0 = ventana oculta, True = esperar a que el supervisor termine.
exitCode = shell.Run(cmd, 0, True)

' El supervisor devuelve 4 (LOCKED) cuando ya hay otra instancia viva. En el
' uso normal eso no es un fallo, es el estado esperado, asi que se normaliza a 0
' para no dejar LastTaskResult en rojo cada vez que se solapan los disparadores.
If exitCode = 4 Then exitCode = 0

WScript.Quit exitCode
