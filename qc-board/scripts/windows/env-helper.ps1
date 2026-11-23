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
