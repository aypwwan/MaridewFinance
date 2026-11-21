# ============================================================================
#  bump-version.ps1 - change or verify every version marker in one step
# ----------------------------------------------------------------------------
#  A release has to update the same six values everywhere (see RELEASE.md).
#  Doing that by hand is how release 1.0.11 shipped an APK whose versionName
#  said 1.0.0: the Android property was spelled the way the SDK ignores.
#
#  Usage:
#    # set every marker to 1.0.13 (the Android versionCode is computed)
#    powershell -File installer\bump-version.ps1 -Version 1.0.13
#
#    # verify they all agree, without writing anything
#    powershell -File installer\bump-version.ps1 -Check
#
#    # verify + build + run the web/worker test suites (needs node for those)
#    powershell -File installer\bump-version.ps1 -Preflight
#
#    # bump, then immediately verify and build
#    powershell -File installer\bump-version.ps1 -Version 1.0.13 -Preflight
# ============================================================================

param(
    [string]$Version = "",
    [switch]$Check,
    [switch]$Preflight
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$appDir = Join-Path $repoRoot 'MaridewFinance.App'
$wwwroot = Join-Path $appDir 'wwwroot'

$paths = @{
    csproj  = Join-Path $appDir 'MaridewFinance.App.csproj'
    update  = Join-Path $appDir 'UpdateService.cs'
    bridge  = Join-Path $wwwroot 'web-bridge.js'
    index   = Join-Path $wwwroot 'index.html'
    sw      = Join-Path $wwwroot 'sw.js'
    android = Join-Path $repoRoot 'MaridewFinance.Android\MaridewFinance.Android.csproj'
}

# Each marker: which file, a human label, the regex whose FIRST capture group
# is the version text, and a replacement template ('$1' is that capture).
$markers = @(
    @{ Key = 'csproj';  Label = 'desktop <Version>';                 Pattern = '<Version>([^<]*)</Version>';                                     Capture = 1; Replace = '<Version>{V}</Version>' }
    @{ Key = 'update';  Label = 'UpdateService.CurrentVersion';      Pattern = 'CurrentVersion = "([^"]*)"';                                    Capture = 1; Replace = 'CurrentVersion = "{V}"' }
    @{ Key = 'bridge';  Label = 'web-bridge WEB_VERSION';            Pattern = "WEB_VERSION = '([^']*)'";                                        Capture = 1; Replace = "WEB_VERSION = '{V}'" }
    @{ Key = 'index';   Label = 'Settings version placeholder';      Pattern = '(id="update-current-version"[^>]*>)([^<]*)(<)';                 Capture = 2; Replace = '${1}{V}${3}' }
    @{ Key = 'sw';      Label = 'service worker CACHE version';      Pattern = "(const CACHE = 'maridew-shell-v)([^']*)(';)";                    Capture = 2; Replace = '${1}{V}${3}' }
    @{ Key = 'android'; Label = 'Android ApplicationDisplayVersion'; Pattern = '<ApplicationDisplayVersion>([^<]*)</ApplicationDisplayVersion>'; Capture = 1; Replace = '<ApplicationDisplayVersion>{V}</ApplicationDisplayVersion>' }
    @{ Key = 'android'; Label = 'Android ApplicationVersion';        Pattern = '<ApplicationVersion>([^<]*)</ApplicationVersion>';               Capture = 1; Replace = '<ApplicationVersion>{CODE}</ApplicationVersion>' }
)

function New-VersionCode([string]$v) {
    $p = $v.Split('.')
    if ($p.Count -ne 3) { throw "Version '$v' must look like 1.2.3" }
    return [int]$p[0] * 10000 + [int]$p[1] * 100 + [int]$p[2]
}

function Get-MarkerValue($marker) {
    $text = Get-Content -Path $paths[$marker.Key] -Raw
    $m = [regex]::Match($text, $marker.Pattern)
    if (-not $m.Success) { return $null }
    return $m.Groups[$marker.Capture].Value.Trim()
}

function Set-MarkerValue($marker, [string]$value) {
    $file = $paths[$marker.Key]
    $text = Get-Content -Path $file -Raw
    $m = [regex]::Match($text, $marker.Pattern)
    if (-not $m.Success) { throw "Could not find '$($marker.Label)' in $file" }
    $replacement = $marker.Replace.Replace('{V}', $value).Replace('{CODE}', (New-VersionCode $value))
    $updated = $text.Substring(0, $m.Index) + $replacement + $text.Substring($m.Index + $m.Length)
    if ($updated -ne $text) {
        [System.IO.File]::WriteAllText($file, $updated)
        return $true
    }
    return $false
}

function Show-Markers([string]$expected) {
    $code = New-VersionCode $expected
    $bad = 0
    Write-Host ""
    Write-Host ("{0,-42} {1,-10} {2}" -f 'marker', 'found', 'expected') -ForegroundColor Cyan
    foreach ($marker in $markers) {
        $want = if ($marker.Replace -like '*{CODE}*') { "$code" } else { $expected }
        $found = Get-MarkerValue $marker
        if ($null -eq $found) {
            Write-Host ("{0,-42} {1,-10} {2}" -f $marker.Label, '<missing>', $want) -ForegroundColor Red
            $bad++
        } elseif ($found -ne $want) {
            Write-Host ("{0,-42} {1,-10} {2}" -f $marker.Label, $found, $want) -ForegroundColor Red
            $bad++
        } else {
            Write-Host ("{0,-42} {1,-10} {2}" -f $marker.Label, $found, $want) -ForegroundColor DarkGray
        }
    }
    Write-Host ""
    return $bad
}

# --- Resolve the version -----------------------------------------------------
$current = Get-MarkerValue $markers[0]
if ($Version -eq "") { $Version = $current }
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Version '$Version' is not a dotted numeric version (e.g. 1.0.13)"
}
$code = New-VersionCode $Version

if (-not $Check) {
    # Refuse to move backwards: installed apps and the update feed only ever
    # accept newer builds, and the Android versionCode must stay monotonic.
    if ($current -and (New-VersionCode $current) -gt $code) {
        throw "Refusing to lower the version from $current to $Version"
    }
    Write-Host "==> Updating every version marker to $Version (Android versionCode $code)" -ForegroundColor Cyan
    foreach ($marker in $markers) {
        $changed = Set-MarkerValue $marker $Version
        Write-Host ("    {0,-42} {1}" -f $marker.Label, $(if ($changed) { 'updated' } else { 'already correct' }))
    }
}

# --- Verify ------------------------------------------------------------------
$bad = Show-Markers $Version
if ($bad -gt 0) {
    Write-Error "$bad marker(s) do not match $Version. Run: installer\bump-version.ps1 -Version $Version"
    exit 1
}
Write-Host "All version markers agree on $Version (Android versionCode $code)." -ForegroundColor Green

if ($Version -ne $current) {
    Write-Host "Reminder: add a '## [$Version]' section to CHANGELOG.md - the release workflow" -ForegroundColor Yellow
    Write-Host "uses it as the release body and the auto-update feed's 'What's new' text." -ForegroundColor Yellow
}

# --- Optional preflight: build + tests ---------------------------------------
if ($Preflight) {
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    Write-Host ""
    Write-Host "==> dotnet build (Release)" -ForegroundColor Cyan
    & dotnet build (Join-Path $appDir 'MaridewFinance.App.csproj') -c Release -v q --nologo
    if ($LASTEXITCODE -ne 0) { throw "dotnet build failed ($LASTEXITCODE)" }

    Write-Host ""
    Write-Host "==> desktop unit tests" -ForegroundColor Cyan
    & dotnet test (Join-Path $repoRoot 'MaridewFinance.Tests/MaridewFinance.Tests.csproj') -c Release -v q --nologo
    if ($LASTEXITCODE -ne 0) { throw "dotnet test failed ($LASTEXITCODE)" }

    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) {
        foreach ($suite in @('parse-check.js', 'run-tests.js', 'worker-tests.js')) {
            Write-Host ""
            Write-Host "==> node tests/$suite" -ForegroundColor Cyan
            & node (Join-Path $repoRoot "tests/$suite")
            if ($LASTEXITCODE -ne 0) { throw "node tests/$suite failed ($LASTEXITCODE)" }
        }
    } else {
        Write-Host ""
        Write-Host "note: node not found - tests/parse-check.js, run-tests.js and worker-tests.js were NOT run locally." -ForegroundColor Yellow
        Write-Host "      CI runs them before every web deploy and release; install Node to gate locally." -ForegroundColor Yellow
    }
    Write-Host ""
    Write-Host "Preflight passed for $Version." -ForegroundColor Green
}
