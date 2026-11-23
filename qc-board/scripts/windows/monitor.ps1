# Health check for the resident board (registered by install-task.ps1 -WithMonitor as the task "QcBoardMonitor", every 5 minutes).
# The QcBoard task itself restarts the board only 3 times; after that a stopped board stays stopped with no notice. This script covers that:
#   - /api/health answers                      -> nothing happens (nothing is logged)
#   - no answer, QcBoard is not running        -> Start-ScheduledTask QcBoard (logged)
#   - no answer, QcBoard is running            -> it may be starting or busy: wait; after 3 checks in a row without an answer, stop and start it
#   - QcBoard is disabled or not registered, or <QC_DATA_DIR>/MAINTENANCE exists -> do nothing (create that file during manual maintenance)
# Logs go to <QC_DATA_DIR>/logs/board-monitor-YYYYMMDD.log (pruned with the board logs). Throws (non-zero exit) when PORT cannot be found.
[CmdletBinding()]
param([int]$TimeoutSec = 10)
$ErrorActionPreference = 'Stop'
$taskName = 'QcBoard'
$maxMisses = 3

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

if (Test-Path (Join-Path $dataDir 'MAINTENANCE')) { return }

$port = if ($env:PORT) { $env:PORT.Trim() } else { Get-EnvValue $envText 'PORT' }
if (-not $port) {
    Write-MonitorLog 'PORT not found (environment or .env); cannot check /api/health'
    throw 'PORT not found'
}

$missFile = Join-Path $logDir 'monitor.misses'
function Get-Misses { if (Test-Path $missFile) { try { return [int](Get-Content $missFile -Raw).Trim() } catch { return 0 } } else { return 0 } }
function Set-Misses([int]$n) {
    if ($n -le 0) { Remove-Item $missFile -Force -ErrorAction SilentlyContinue; return }
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Set-Content -Path $missFile -Value $n
}

$answered = $false
try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec $TimeoutSec -UseBasicParsing
    $answered = ($r.StatusCode -eq 200)
} catch {
    $answered = $false
}
if ($answered) { Set-Misses 0; return }

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) { Write-MonitorLog "no health answer on port $port, but task $taskName is not registered"; return }
$state = "$($task.State)"
if ($state -eq 'Disabled') { Write-MonitorLog "no health answer on port $port; $taskName is disabled, leaving it"; return }
if ($state -eq 'Running') {
    $misses = (Get-Misses) + 1
    if ($misses -lt $maxMisses) { Set-Misses $misses; return }
    Write-MonitorLog "no health answer on port $port for $misses checks while $taskName is running; stopping and starting $taskName"
    Set-Misses 0
    Stop-ScheduledTask -TaskName $taskName
    Start-ScheduledTask -TaskName $taskName
    return
}
Write-MonitorLog "no health answer on port $port and $taskName is $state; starting $taskName"
Set-Misses 0
Start-ScheduledTask -TaskName $taskName
