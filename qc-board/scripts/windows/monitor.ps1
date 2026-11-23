# Health check for the resident board (registered by install-task.ps1 -WithMonitor as the task "QcBoardMonitor", every 5 minutes).
# The QcBoard task itself restarts the board only 3 times; after that a stopped board stays stopped with no notice. This script covers that:
#   - /api/health answers (on any probed address)  -> nothing happens (nothing is logged); counters reset
#   - no answer, QcBoard is not running             -> Start-ScheduledTask QcBoard (logged)
#   - no answer, QcBoard is running                 -> it may be starting or busy: wait; after 3 checks in a row without an answer, stop and start it
#   - QcBoard is disabled or not registered         -> do nothing
#   - <QC_DATA_DIR>/MAINTENANCE exists              -> do nothing, but only while the file is younger than 2 hours (a forgotten file is ignored and logged)
#   - 3 restarts in a row did not bring it back     -> back off: no restart for 30 minutes (logged), then one more try, and so on
# Probe addresses: 127.0.0.1, plus QC_HOST (environment, then .env) when it is a specific address or name. The board only accepts
# Host 127.0.0.1:<PORT> or localhost:<PORT>, so the Host header is always 127.0.0.1:<PORT>. Any answer on any address means "healthy".
# Logs go to <QC_DATA_DIR>/logs/board-monitor-YYYYMMDD.log (pruned with the board logs); counters in <QC_DATA_DIR>/logs/monitor.state.
# Throws (non-zero exit) when PORT cannot be found.
[CmdletBinding()]
param([int]$TimeoutSec = 10)
$ErrorActionPreference = 'Stop'
$taskName = 'QcBoard'
$maxMisses = 3
$maxRestarts = 3
$backoffMinutes = 30
$maintenanceMaxAgeHours = 2

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $PSScriptRoot 'env-helper.ps1')
$envFile = Join-Path $root '.env'
$envText = if (Test-Path $envFile) { Get-Content $envFile -Raw } else { '' }
if ($null -eq $envText) { $envText = '' }
$dataDir = Get-BoardDataDir $root $envText
$logDir = Join-Path $dataDir 'logs'

function Write-MonitorLog([string]$Line) {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $file = Join-Path $logDir ('board-monitor-{0}.log' -f (Get-Date -Format 'yyyyMMdd'))
    Add-Content -Path $file -Encoding utf8 -Value ('# {0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $Line)
}

$maintenance = Join-Path $dataDir 'MAINTENANCE'
if (Test-Path $maintenance) {
    $ageHours = ((Get-Date) - (Get-Item $maintenance).LastWriteTime).TotalHours
    if ($ageHours -le $maintenanceMaxAgeHours) { return }
    Write-MonitorLog ("ignoring a stale MAINTENANCE file ({0:N1} hours old, older than {1} hours); remove it when maintenance is over" -f $ageHours, $maintenanceMaxAgeHours)
}

$port = if ($env:PORT) { $env:PORT.Trim() } else { Get-EnvValue $envText 'PORT' }
if (-not $port) {
    Write-MonitorLog 'PORT not found (environment or .env); cannot check /api/health'
    throw 'PORT not found'
}

# The addresses to probe.
$hosts = @('127.0.0.1')
$boundHost = if ($env:QC_HOST) { $env:QC_HOST.Trim() } else { Get-EnvValue $envText 'QC_HOST' }
if ($boundHost -and $boundHost -notin @('0.0.0.0', '::', '[::]', '127.0.0.1', 'localhost')) {
    $hosts += $(if ($boundHost.Contains(':') -and -not $boundHost.StartsWith('[')) { "[$boundHost]" } else { $boundHost })
}

# Counters (consecutive misses while running, consecutive restarts that did not bring the board back, time of the last restart).
$stateFile = Join-Path $logDir 'monitor.state'
function Get-State {
    # lastRestartEpoch: Unix seconds of the last restart (a number, so no date parsing or time zone is involved)
    $s = [pscustomobject]@{ misses = 0; restarts = 0; lastRestartEpoch = 0 }
    if (Test-Path $stateFile) {
        try {
            $j = Get-Content $stateFile -Raw | ConvertFrom-Json
            $s.misses = [int]$j.misses
            $s.restarts = [int]$j.restarts
            $s.lastRestartEpoch = [long]$j.lastRestartEpoch
        } catch { }
    }
    return $s
}
function Save-State($s) {
    if ($s.misses -le 0 -and $s.restarts -le 0) { Remove-Item $stateFile -Force -ErrorAction SilentlyContinue; return }
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Set-Content -Path $stateFile -Value (ConvertTo-Json -Compress $s)
}

$answered = $false
foreach ($h in $hosts) {
    try {
        $r = Invoke-WebRequest -Uri "http://${h}:$port/api/health" -Headers @{ Host = "127.0.0.1:$port" } -TimeoutSec $TimeoutSec -UseBasicParsing
        if ($r.StatusCode -eq 200) { $answered = $true; break }
    } catch { }
}
$state = Get-State
if ($answered) { $state.misses = 0; $state.restarts = 0; Save-State $state; return }

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) { Write-MonitorLog "no health answer on port $port, but task $taskName is not registered"; return }
$taskState = "$($task.State)"
if ($taskState -eq 'Disabled') { Write-MonitorLog "no health answer on port $port; $taskName is disabled, leaving it"; return }

# Decide whether a restart is due.
$restartDue = $true
if ($taskState -eq 'Running') {
    $state.misses++
    if ($state.misses -lt $maxMisses) { Save-State $state; return }
}
# Back off after $maxRestarts restarts in a row that did not bring the board back.
if ($state.restarts -ge $maxRestarts -and $state.lastRestartEpoch -gt 0) {
    $since = ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $state.lastRestartEpoch) / 60.0
    if ($since -lt $backoffMinutes) {
        Write-MonitorLog ("backoff: {0} restarts in a row did not bring the board back (no health answer on port {1}); not trying again for {2} minutes (last attempt {3:N0} minutes ago). Check data/logs/board-*.log" -f $state.restarts, $port, $backoffMinutes, $since)
        Save-State $state
        return
    }
}

if ($taskState -eq 'Running') {
    Write-MonitorLog "no health answer on port $port for $($state.misses) checks while $taskName is running; stopping and starting $taskName"
    Stop-ScheduledTask -TaskName $taskName
} else {
    Write-MonitorLog "no health answer on port $port and $taskName is $taskState; starting $taskName"
}
$state.misses = 0
$state.restarts++
$state.lastRestartEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
Save-State $state
Start-ScheduledTask -TaskName $taskName
