# 図面ボード(qc-board)を常駐で動かす。タスクスケジューラ(QcBoard)から呼ばれる。手で流してもよい。
# node の標準出力・標準エラーを data/logs/board-YYYYMMDD.log に追記する(日付は 1 行ごとに数えるので、日をまたぐと次の日のファイルに続く)。
# .env の中身は表示しない。確かめるのは PORT という名前が書いてあるかだけ。
# 終了コード: 2 = 準備が足りない(.env に PORT が無い・dist/client が無い・node が無い)/ それ以外は node の終了コード。
$ErrorActionPreference = 'Stop'

# qc-board/ へ移ってから動かす(.env・config/gembase.json・data/ は、この作業フォルダからの相対で読む)
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

$logDir = Join-Path $root 'data/logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
function Get-LogFile { Join-Path $logDir ("board-{0}.log" -f (Get-Date -Format 'yyyyMMdd')) }
function Write-Log([string]$Line) { Add-Content -Path (Get-LogFile) -Encoding utf8 -Value $Line }
# 準備が足りないときは、画面(手で流したとき)とログ(タスクスケジューラが流したとき)の両方に出して終わる
function Stop-Setup([string]$Message) {
    Write-Host $Message
    Write-Log ("# {0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $Message)
    exit 2
}

# ポートは .env の PORT で決める(既定ポートは使わない)。無ければ、ほかのサーバーとぶつからないよう台帳から採番させる
$envFile = Join-Path $root '.env'
$hasPort = (Test-Path $envFile) -and [bool](Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*\S' -Quiet)
if (-not $hasPort) {
    Stop-Setup '.env に PORT がありません。~/.claude/PORTS.md から採番して .env に書いてください(. C:/dev/tools/ports.ps1; Get-FreePort -Band proj で空きを調べ、台帳に書く)'
}
if (-not (Test-Path (Join-Path $root 'dist/client'))) {
    Stop-Setup 'dist/client がありません。npm run build を先に実行してください'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Stop-Setup 'node が PATH にありません。タスクを動かすユーザーの PATH に node を入れてください'
}

# node は UTF-8 で書く。受ける側も合わせないと、日本語のログが文字化けする
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

Write-Log ("# {0} run start" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'))
& node --env-file-if-exists=.env node_modules/tsx/dist/cli.mjs server/src/index.ts *>&1 | ForEach-Object { Write-Log ([string]$_) }
$code = $LASTEXITCODE
Write-Log ("# {0} run end exit={1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $code)
exit $code
