# Shared by run.ps1 (dot-sourced). Reads one value from .env text the same way for every caller.
# Tolerates a BOM on the first line (Windows PowerShell 5.1 "Set-Content -Encoding utf8"), CRLF, spaces around "=", and single or double quotes.
# Returns '' when the key is absent or its value is empty (PORT="" counts as missing). Never prints anything.
# Only use the result for values that are safe to show (PORT, QC_DATA_DIR); never echo token values.
function Get-EnvValue([string]$Text, [string]$Key) {
    $Text = $Text.TrimStart([char]0xFEFF)
    foreach ($line in ($Text -split "`r?`n")) {
        if ($line -match ('^\s*' + [regex]::Escape($Key) + '\s*=\s*(.*?)\s*$')) {
            return $Matches[1].Trim().Trim('"').Trim("'").Trim()
        }
    }
    return ''
}

# The data folder: QC_DATA_DIR from the environment, else from .env, else <root>/data. A relative value is relative to the qc-board folder.
# Logs (board-*.log, board-monitor-*.log) live in its logs/ folder, next to what the server writes.
function Get-BoardDataDir([string]$Root, [string]$EnvText) {
    $value = if ($env:QC_DATA_DIR) { $env:QC_DATA_DIR } else { Get-EnvValue $EnvText 'QC_DATA_DIR' }
    if (-not $value) { $value = 'data' }
    if ([System.IO.Path]::IsPathRooted($value)) { return $value }
    return (Join-Path $Root $value)
}
