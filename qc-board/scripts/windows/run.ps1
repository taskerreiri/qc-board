# 図面ボード(qc-board)を常駐で動かす。タスクスケジューラ(QcBoard)から呼ばれる。手で流してもよい。
# node の標準出力・標準エラーを data/logs/board-YYYYMMDD.log に追記する(日付は 1 行ごとに数えるので、日をまたぐと次の日のファイルに続く)。
# .env の中身は表示しない。確かめるのは PORT という名前が書いてあるかだけ。
# 終了コード: 2 = 準備が足りない(.env に PORT が無い・dist/client が無い・node が無い)/ それ以外は node の終了コード。
$ErrorActionPreference = 'Stop'

# qc-board/ へ移ってから動かす(.env・config/gembase.json・data/ は、この作業フォルダからの相対で読む)
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $root

# .env の読み方は 1 か所(env-helper.ps1)。BOM・引用符・CRLF を許し、値が空(PORT="")なら無いものとして扱う
. (Join-Path $PSScriptRoot 'env-helper.ps1')
$envFile = Join-Path $root '.env'
$envText = if (Test-Path $envFile) { Get-Content $envFile -Raw } else { '' }
if ($null -eq $envText) { $envText = '' }

# ログの置き場は、サーバーのデータと同じ QC_DATA_DIR の logs/(環境変数が先、無ければ .env、どちらも無ければ qc-board/data)。相対なら qc-board/ から。
# バックアップ(QC_DATA_DIR を写す)にも入る。古いログ(30 日より前の board-*.log)は、起動のたびに消す
$dataDirValue = if ($env:QC_DATA_DIR) { $env:QC_DATA_DIR } else { Get-EnvValue $envText 'QC_DATA_DIR' }
if (-not $dataDirValue) { $dataDirValue = 'data' }
$dataDir = if ([System.IO.Path]::IsPathRooted($dataDirValue)) { $dataDirValue } else { Join-Path $root $dataDirValue }
$logDir = Join-Path $dataDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Get-ChildItem -Path $logDir -Filter 'board-*.log' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^board-\d{8}\.log$' -and $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
    Remove-Item -Force -ErrorAction SilentlyContinue
function Get-LogFile { Join-Path $logDir ("board-{0}.log" -f (Get-Date -Format 'yyyyMMdd')) }
function Write-Log([string]$Line) { Add-Content -Path (Get-LogFile) -Encoding utf8 -Value $Line }
# 準備が足りないときは、画面(手で流したとき)とログ(タスクスケジューラが流したとき)の両方に出して終わる
function Stop-Setup([string]$Message) {
    Write-Host $Message
    Write-Log ("# {0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $Message)
    exit 2
}

# ポートは .env の PORT で決める(既定ポートは使わない)。無ければ、ほかのサーバーとぶつからないよう台帳から採番させる
# 環境変数 PORT が先(node の --env-file も、すでにある環境変数は上書きしない)。.env の値は、BOM つきでも node が読めるよう環境変数にして渡す
$portValue = if ($env:PORT) { $env:PORT.Trim() } else { Get-EnvValue $envText 'PORT' }
if (-not $portValue) {
    Stop-Setup '.env に PORT がありません。~/.claude/PORTS.md から採番して .env に書いてください(. C:/dev/tools/ports.ps1; Get-FreePort -Band proj で空きを調べ、台帳に書く)'
}
if (-not (Test-Path (Join-Path $root 'dist/client'))) {
    Stop-Setup 'dist/client がありません。npm run build を先に実行してください'
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Stop-Setup 'node が PATH にありません。タスクを動かすユーザーの PATH に node を入れてください'
}

$env:PORT = $portValue

# node は UTF-8 で書く。受ける側も合わせないと、日本語のログが文字化けする
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

Write-Log ("# {0} run start" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'))
& node --env-file-if-exists=.env node_modules/tsx/dist/cli.mjs server/src/index.ts *>&1 | ForEach-Object { Write-Log ([string]$_) }
$code = $LASTEXITCODE
Write-Log ("# {0} run end exit={1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $code)
exit $code
