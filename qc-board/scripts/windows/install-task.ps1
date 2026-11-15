# Registers the Task Scheduler task "QcBoard" (replaces an existing one). The task keeps the board server running.
#   -Mode LoggedOn : starts at logon, runs only while the user is signed in (default)
#   -Mode Always   : starts at boot, runs signed out too (S4U)
# The task runs scripts/windows/run.ps1 with the qc-board folder as its working directory.
# If the server stops with a failure it is restarted after 1 minute, up to 3 times.
# Use -WhatIf to build everything and check the parameters without registering anything.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('LoggedOn', 'Always')][string]$Mode = 'LoggedOn'
)
$ErrorActionPreference = 'Stop'

$taskName = 'QcBoard'
$runPs1 = Join-Path $PSScriptRoot 'run.ps1'
if (-not (Test-Path $runPs1)) { throw "run.ps1 not found: $runPs1" }
$boardDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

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

if ($PSCmdlet.ShouldProcess($taskName, "register (mode=$Mode, working directory=$boardDir)")) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
    Write-Host "registered $taskName (mode=$Mode, working directory=$boardDir)"
    Write-Host "start it now with: Start-ScheduledTask -TaskName $taskName"
}
