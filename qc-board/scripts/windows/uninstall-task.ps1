# Removes the Task Scheduler tasks "QcBoardMonitor" (if registered; removed first so it cannot start the board again) and "QcBoard"
# (no error when absent). A running instance is stopped first.
# Stopping through Task Scheduler ends the process without SIGTERM, so edits from the last second may be lost.
$ErrorActionPreference = 'Stop'
foreach ($taskName in @('QcBoardMonitor', 'QcBoard')) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        if ("$($task.State)" -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "removed $taskName"
    } else {
        Write-Host "$taskName is not registered"
    }
}
