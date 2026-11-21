# ============================================================================
#  get-release-notes.ps1 - print the CHANGELOG.md section for one release
# ----------------------------------------------------------------------------
#  The release workflow calls this so a release never ships with placeholder
#  notes ("Release 1.0.12.") again: the same text becomes the GitHub Release
#  body and the "What's new" line in the auto-update feed.
#
#  Usage:
#    powershell -File installer\get-release-notes.ps1 -Version 1.0.12 -Markdown
#    powershell -File installer\get-release-notes.ps1 -Version 1.0.12 -SingleLine
#
#  -Markdown   the section as written (release body)
#  -SingleLine the section's bullet points on one line, for the feed's "notes"
#              field (the app's JSON reader has no escape handling, so the
#              feed must stay free of quotes and newlines)
#
#  Exits 1 when CHANGELOG.md has no section for the requested version.
# ============================================================================

param(
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$Changelog = "",
    [switch]$Markdown,
    [switch]$SingleLine
)

$ErrorActionPreference = 'Stop'

if ($Changelog -eq "") {
    $Changelog = Join-Path (Split-Path -Parent $PSScriptRoot) 'CHANGELOG.md'
}
if (-not (Test-Path $Changelog)) {
    Write-Error "No changelog at $Changelog"
    exit 1
}

# Accept "## [1.0.12] - 2026-11-21", "## [1.0.12]" and "## 1.0.12".
$heading = '^##\s*\[?' + [regex]::Escape($Version) + '\]?\s*(?:-.*)?$'
$lines = Get-Content -Path $Changelog
$start = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match $heading) { $start = $i; break }
}
if ($start -lt 0) {
    Write-Error ("CHANGELOG.md has no '## [$Version]' section. Add one before tagging - " +
                 "the release workflow copies it into the release and the update feed.")
    exit 1
}

$body = New-Object System.Collections.Generic.List[string]
for ($i = $start + 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^##\s') { break }
    $body.Add($lines[$i])
}

if ($SingleLine) {
    # Bullets wrap across source lines, so a continuation line belongs to the
    # bullet above it - otherwise the one-line summary reads like broken
    # fragments.
    $raw = New-Object System.Collections.Generic.List[string]
    $current = ""
    foreach ($line in $body) {
        if ($line -match '^\s*[-*]\s+(.+)$') {
            if ($current -ne "") { $raw.Add($current) }
            $current = $Matches[1].Trim()
        } elseif ($line -match '^\s*#{1,6}\s') {
            if ($current -ne "") { $raw.Add($current); $current = "" }
        } elseif ($line.Trim() -ne "" -and $current -ne "") {
            $current = $current + " " + $line.Trim()
        }
    }
    if ($current -ne "") { $raw.Add($current) }

    $items = @()
    foreach ($item in $raw) {
        $item = $item -replace '\[([^\]]+)\]\([^)]*\)', '$1'   # markdown links -> text
        $item = $item -replace '[*_`]', ''                     # emphasis/code markers
        $item = ($item -replace '\s+', ' ').Trim()
        if ($item) { $items += $item }
    }
    if ($items.Count -eq 0) {
        $text = (($body -join ' ') -replace '[*_`#]', '' -replace '\s+', ' ').Trim()
    } else {
        $text = $items -join ' | '
    }
    # The feed shows this in one line; keep it readable.
    if ($text.Length -gt 600) {
        $text = $text.Substring(0, 600)
        $cut = $text.LastIndexOf(' | ')
        if ($cut -gt 200) { $text = $text.Substring(0, $cut) }
    }
    if ($text -eq "") {
        Write-Error "The CHANGELOG.md section for $Version is empty."
        exit 1
    }
    Write-Output $text
} else {
    # Drop leading/trailing blank lines; keep the section's own subheadings.
    $out = (($body -join "`n").TrimEnd())
    while ($out.StartsWith("`n")) { $out = $out.Substring(1) }
    if ($out -eq "") {
        Write-Error "The CHANGELOG.md section for $Version is empty."
        exit 1
    }
    Write-Output $out
}
