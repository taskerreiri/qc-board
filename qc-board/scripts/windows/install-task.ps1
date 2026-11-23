# Registers the Task Scheduler task "QcBoard" (replaces an existing one). The task keeps the board server running.
#   -Mode LoggedOn : starts at logon, runs only while the user is signed in (default)
#   -Mode Always   : starts at boot, runs signed out too (S4U)
#   -WithMonitor   : also registers "QcBoardMonitor", which runs monitor.ps1 every 5 minutes and starts the board again when
#                    /api/health does not answer (the restart policy below gives up after 3 tries). Off by default.
# The task runs scripts/windows/run.ps1 with the qc-board folder as its working directory.
# If the server stops with a failure it is restarted after 1 minute, up to 3 times.
# Replacing an existing task is safe: its definition is exported to XML first (also saved under %TEMP%), a running instance is stopped,
# and if registering the new definition fails the exported one is registered again, so a working task is never left missing.
# While the QcBoard task is stopped and replaced, <QC_DATA_DIR>/MAINTENANCE is created (and removed afterwards, also when the replacement fails;
# a MAINTENANCE file somebody else created is left alone) so that the monitor task does not start the board again during the wait.
# Use -WhatIf to build everything and check the parameters without registering anything.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('LoggedOn', 'Always')][string]$Mode = 'LoggedOn',
    [switch]$WithMonitor
)
$ErrorActionPreference = 'Stop'

$taskName = 'QcBoard'
$monitorTaskName = 'QcBoardMonitor'
$runPs1 = Join-Path $PSScriptRoot 'run.ps1'
if (-not (Test-Path $runPs1)) { throw "run.ps1 not found: $runPs1" }
$monitorPs1 = Join-Path $PSScriptRoot 'monitor.ps1'
if ($WithMonitor -and -not (Test-Path $monitorPs1)) { throw "monitor.ps1 not found: $monitorPs1" }
$boardDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $PSScriptRoot 'env-helper.ps1')
$envFile = Join-Path $boardDir '.env'
$envText = if (Test-Path $envFile) { Get-Content $envFile -Raw } else { '' }
if ($null -eq $envText) { $envText = '' }
$maintenanceFlag = Join-Path (Get-BoardDataDir $boardDir $envText) 'MAINTENANCE'

$pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$action = New-ScheduledTaskAction -Execute $pwsh -Argument ('-NoProfile -WindowStyle Hidden -File "{0}"' -f $runPs1) -WorkingDirectory $boardDir

$userId = "$env:USERDOMAIN\$env:USERNAME"
$trigger = if ($Mode -eq 'Always') { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $userId }

# A resident server: no execution time limit (the default would stop it after 72 hours), one instance only,
# and a restart after 1 minute (3 times at most) when run.ps1 exits with a failure.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

$principal = if ($Mode -eq 'Always') {
    New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U -RunLevel Limited
} else {
    New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
}

# Replaces a task without ever leaving it missing: export the old one, stop it, remove it, register the new one;
# when registering fails, put the exported one back and rethrow.
function Set-TaskSafely([string]$Name, $Action, $Trigger, $Settings, $Principal) {
    $existing = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    $oldXml = $null
    # the monitor must not start the board again while it is being stopped and replaced (only for the board task itself)
    $madeFlag = $false
    if ($existing -and $Name -eq $taskName -and -not (Test-Path $maintenanceFlag)) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $maintenanceFlag) | Out-Null
        Set-Content -Path $maintenanceFlag -Value ('install-task.ps1 {0}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss')) -Encoding utf8
        $madeFlag = $true
    }
    try {
    if ($existing) {
        $oldXml = [string](Export-ScheduledTask -TaskName $Name)
        $saved = Join-Path ([System.IO.Path]::GetTempPath()) "$Name-task-backup.xml"
        Set-Content -Path $saved -Value $oldXml -Encoding utf8
        if ("$($existing.State)" -eq 'Running') {
            Stop-ScheduledTask -TaskName $Name
            # wait (up to 15 s) until it is really stopped, so the new definition does not start next to a still-running node
            $stopped = $false
            for ($i = 0; $i -lt 30; $i++) {
                $now = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
                if (-not $now -or "$($now.State)" -ne 'Running') { $stopped = $true; break }
                Start-Sleep -Milliseconds 500
            }
            if (-not $stopped) {
                # Unregistering now would leave the old node holding the port while the new task starts a second one (which then fails).
                # Nothing has been changed yet, so the old task stays exactly as it was.
                throw "$Name is still running 15 seconds after it was asked to stop, so it was NOT replaced (the old process would keep the port). The existing task was left as it was. Stop it ('Stop-ScheduledTask -TaskName $Name' and end a leftover node process), then run this script again."
            }
        }
        Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    }
    try {
        Register-ScheduledTask -TaskName $Name -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -ErrorAction Stop | Out-Null
    } catch {
        if ($oldXml) {
            Register-ScheduledTask -TaskName $Name -Xml $oldXml | Out-Null
            Write-Host "registering the new $Name failed; restored the previous $Name (a copy of it is in $saved)"
        }
        throw
    }
    } finally {
        if ($madeFlag) { Remove-Item -Path $maintenanceFlag -Force -ErrorAction SilentlyContinue }
    }
}

if ($PSCmdlet.ShouldProcess($taskName, "register (mode=$Mode, working directory=$boardDir)")) {
    Set-TaskSafely $taskName $action $trigger $settings $principal
    Write-Host "registered $taskName (mode=$Mode, working directory=$boardDir)"
    Write-Host "start it now with: Start-ScheduledTask -TaskName $taskName"
}

if ($WithMonitor -and $PSCmdlet.ShouldProcess($monitorTaskName, 'register (every 5 minutes)')) {
    $mAction = New-ScheduledTaskAction -Execute $pwsh -Argument ('-NoProfile -WindowStyle Hidden -File "{0}"' -f $monitorPs1) -WorkingDirectory $boardDir
    $mTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
    $mSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Set-TaskSafely $monitorTaskName $mAction $mTrigger $mSettings $principal
    Write-Host "registered $monitorTaskName (every 5 minutes; skips while <QC_DATA_DIR>/MAINTENANCE exists; Disable-ScheduledTask -TaskName $monitorTaskName to pause it)"
}
