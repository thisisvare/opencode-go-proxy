<#
.SYNOPSIS
  Registra (o quita) el arranque automatico del proxy de OpenCode Go.

.DESCRIPTION
  Crea una tarea programada de Windows que lanza start-proxy.vbs al iniciar
  sesion. La tarea es de alcance usuario (no requiere administrador) y usa
  wscript para que no se vea ninguna ventana de consola.

  La tarea se relanza automaticamente si el supervisor muere (3 intentos, 1
  minuto de espera) y no tiene limite de tiempo de ejecucion.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 install

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 status
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('install', 'uninstall', 'status', 'start', 'stop', 'restart')]
  [string]$Action = 'status',

  [string]$TaskName = 'OpenCodeGoProxy',
  [string]$SyncTaskName = 'OpenCodeGoModelSync',
  [int]$Port = 8788,
  [int]$SyncIntervalHours = 6
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher  = Join-Path $scriptDir 'start-proxy.vbs'
$supervisor = Join-Path $scriptDir 'supervisor.mjs'
$syncScript = Join-Path $scriptDir 'sync-models.mjs'

function Get-HealthUrl { "http://127.0.0.1:$Port/healthz" }

function Invoke-Health {
  try {
    $r = Invoke-WebRequest -Uri (Get-HealthUrl) -UseBasicParsing -TimeoutSec 3
    if ($r.StatusCode -eq 200) { return ($r.Content | ConvertFrom-Json) }
    return $null
  } catch {
    return $null
  }
}

# Para el arbol entero del proxy. Parar la tarea NO alcanza: la tarea lanza un
# wscript que retorna enseguida, asi que el supervisor y el proxy quedan
# huerfanos y siguen escuchando en el puerto.
#
# Las raices se reconocen por la linea de comandos (supervisor.mjs o
# start-proxy.vbs de ESTE directorio) y desde ahi se baja a los descendientes.
# El proxy nunca se busca por nombre suelto: puede haber otro corriendo por
# fuera (el caso del puerto 8787) y matarlo tumbaria la sesion de VS Code.
function Stop-OurTree {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

  # Margen para que el arbol muera solo tras parar la tarea.
  for ($i = 0; $i -lt 15; $i++) {
    if (-not (Invoke-Health)) { break }
    Start-Sleep -Milliseconds 400
  }

  $all = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID })
  $roots = @($all | Where-Object {
    ($_.Name -eq 'node.exe' -or $_.Name -eq 'wscript.exe') -and
    $_.CommandLine -and (
      $_.CommandLine -like "*$supervisor*" -or
      $_.CommandLine -like "*$launcher*"
    )
  })

  $picked = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($r in $roots) { [void]$picked.Add([int]$r.ProcessId) }

  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) {
      $childId = [int]$p.ProcessId
      if (-not $picked.Contains($childId) -and $picked.Contains([int]$p.ParentProcessId)) {
        [void]$picked.Add($childId)
        $changed = $true
      }
    }
  }

  # De hojas a raices: si se mata primero al padre, los hijos ya no existen
  # cuando les toca el turno y taskkill protesta.
  $depthOf = @{}
  function Get-Depth($procId) {
    if ($depthOf.ContainsKey($procId)) { return $depthOf[$procId] }
    $node = $all | Where-Object { [int]$_.ProcessId -eq $procId } | Select-Object -First 1
    if (-not $node -or -not $picked.Contains([int]$node.ParentProcessId)) {
      $depthOf[$procId] = 0
      return 0
    }
    $value = 1 + (Get-Depth ([int]$node.ParentProcessId))
    $depthOf[$procId] = $value
    return $value
  }

  $targets = @($all | Where-Object {
    $picked.Contains([int]$_.ProcessId) -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'wscript.exe')
  } | Sort-Object -Property @{ Expression = { Get-Depth ([int]$_.ProcessId) } } -Descending)

  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  foreach ($target in $targets) {
    # /T por si quedo algun nieto fuera del conjunto calculado.
    & taskkill /PID $target.ProcessId /T /F 2>&1 | Out-Null
    Write-Host "  detenido PID $($target.ProcessId) ($($target.Name))"
  }
  $ErrorActionPreference = $previous

  Remove-Item (Join-Path $scriptDir 'supervisor.lock') -Force -ErrorAction SilentlyContinue
}

function Show-Status {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host "Tarea '$TaskName': $($task.State)" -ForegroundColor Green
    if ($info) {
      Write-Host "  ultima ejecucion : $($info.LastRunTime)"
      Write-Host "  ultimo resultado : $($info.LastTaskResult)"
      Write-Host "  proxima ejecucion: $($info.NextRunTime)"
    }
  } else {
    Write-Host "Tarea '$TaskName': no registrada" -ForegroundColor Yellow
  }

  $health = Invoke-Health
  if ($health) {
    Write-Host "Proxy en $Port : OK (uptime $($health.uptime_s)s, modelos cacheados: $($health.models_cached))" -ForegroundColor Green
  } else {
    Write-Host "Proxy en $Port : sin respuesta" -ForegroundColor Yellow
  }

  $lock = Join-Path $scriptDir 'supervisor.lock'
  if (Test-Path $lock) {
    $raw = Get-Content $lock -Raw -ErrorAction SilentlyContinue
    Write-Host "Lock: $($raw -replace '\s+', ' ')"
  } else {
    Write-Host 'Lock: sin lock activo'
  }

  $syncTask = Get-ScheduledTask -TaskName $SyncTaskName -ErrorAction SilentlyContinue
  if ($syncTask) {
    $syncInfo = Get-ScheduledTaskInfo -TaskName $SyncTaskName -ErrorAction SilentlyContinue
    Write-Host "Tarea '$SyncTaskName': $($syncTask.State) (ultima: $($syncInfo.LastRunTime), resultado: $($syncInfo.LastTaskResult))" -ForegroundColor Green
  } else {
    Write-Host "Tarea '$SyncTaskName': no registrada" -ForegroundColor Yellow
  }
}

switch ($Action) {
  'install' {
    foreach ($required in @($launcher, $supervisor)) {
      if (-not (Test-Path $required)) { throw "Falta el archivo requerido: $required" }
    }

    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
      Write-Host "La tarea '$TaskName' ya existe; se reemplaza."
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }

    $taskAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$launcher`"" -WorkingDirectory $scriptDir

    # Disparador 1: al iniciar sesion.
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

    # Disparador 2: repeticion cada minuto, indefinidamente, a partir de ahora.
    #
    # Este es el mecanismo de auto-recuperacion que de verdad funciona. La
    # politica -RestartCount del Programador solo se aplica cuando la accion
    # termina con error y, en la practica, no relanza la tarea (comprobado en
    # el registro Operational: evento 201 y la tarea se queda en 'Ready').
    #
    # La repeticion tiene que colgar de un disparador de hora: si se cuelga de
    # LogonTrigger, la tarea se programa una sola vez y no vuelve a repetirse.
    #
    # Con MultipleInstances=IgnoreNew, mientras el supervisor este vivo la
    # tarea figura 'Running' y las repeticiones se ignoran (no se crea un
    # segundo supervisor). Si el proceso muere (crash, cambio de red, kill),
    # la tarea pasa a 'Ready' y la siguiente repeticion lo relanza en menos de
    # un minuto.
    $repetitionTrigger = $null
    try {
      # Sin -RepetitionDuration el Programador interpreta "indefinidamente"
      # (Duration vacia en el XML).
      $repetitionTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
        -RepetitionInterval (New-TimeSpan -Minutes 1)
      $repetitionTrigger.Repetition.StopAtDurationEnd = $false
    } catch {
      $repetitionTrigger = $null
    }
    if ($repetitionTrigger) {
      $taskTrigger = @($logonTrigger, $repetitionTrigger)
    } else {
      Write-Host 'Aviso: no se pudo anadir la repeticion de 1 minuto; queda solo el disparador de inicio de sesion.' -ForegroundColor Yellow
      $taskTrigger = @($logonTrigger)
    }
    $taskSettings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -DontStopOnIdleEnd `
      -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -MultipleInstances IgnoreNew `
      -RestartCount 3 `
      -RestartInterval (New-TimeSpan -Minutes 1)
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask `
      -TaskName $TaskName `
      -Action $taskAction `
      -Trigger $taskTrigger `
      -Settings $taskSettings `
      -Principal $taskPrincipal `
      -Description 'Mantiene vivo el proxy de OpenCode Go (supervisor.mjs) al iniciar sesion.' | Out-Null

    Write-Host "Tarea '$TaskName' registrada. Se ejecutara al iniciar sesion." -ForegroundColor Green

    # Tarea secundaria: refresca la lista de modelos del picker cada N horas.
    if (Test-Path $syncScript) {
      $syncExisting = Get-ScheduledTask -TaskName $SyncTaskName -ErrorAction SilentlyContinue
      if ($syncExisting) { Unregister-ScheduledTask -TaskName $SyncTaskName -Confirm:$false }

      $nodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe'
      if (-not (Test-Path $nodeExe)) { $nodeExe = 'node.exe' }

      $syncArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"& '$nodeExe' '$syncScript' --quiet | Out-Null`""
      $syncAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $syncArgs -WorkingDirectory $scriptDir
      $syncTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(5) `
        -RepetitionInterval (New-TimeSpan -Hours $SyncIntervalHours)
      $syncSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
      $syncPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

      Register-ScheduledTask -TaskName $SyncTaskName -Action $syncAction -Trigger $syncTrigger `
        -Settings $syncSettings -Principal $syncPrincipal `
        -Description 'Sincroniza el grupo "OpenCode Go" del picker de modelos de Copilot Chat.' | Out-Null

      Write-Host "Tarea '$SyncTaskName' registrada (cada $SyncIntervalHours h)." -ForegroundColor Green
    }

    Show-Status
  }

  'uninstall' {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Host "Tarea '$TaskName' eliminada." -ForegroundColor Green
    } else {
      Write-Host "La tarea '$TaskName' no estaba registrada." -ForegroundColor Yellow
    }
    if (Get-ScheduledTask -TaskName $SyncTaskName -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $SyncTaskName -Confirm:$false
      Write-Host "Tarea '$SyncTaskName' eliminada." -ForegroundColor Green
    }
  }

  'start' {
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Tarea '$TaskName' iniciada." -ForegroundColor Green
  }

  'stop' {
    Stop-OurTree
    Write-Host "Proxy detenido." -ForegroundColor Green
  }

  'restart' {
    Stop-OurTree
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Tarea '$TaskName' reiniciada." -ForegroundColor Green
  }

  default { Show-Status }
}
