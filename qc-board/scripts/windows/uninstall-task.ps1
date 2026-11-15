# Removes the Task Scheduler task "QcBoard" (no error when it is absent). A running instance is stopped first.
# Stopping through Task Scheduler ends the process without SIGTERM, so edits from the last second may be lost.
$ErrorActionPreference = 'Stop'
$taskName = 'QcBoard'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
    if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "removed $taskName"
} else {
    Write-Host "$taskName is not registered"
}
