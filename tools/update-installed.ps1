# One-off: refresh the installed "Maridew Finance" copy with the freshly
# published build (the Program Files install predates the current source).
# Run elevated: powershell -ExecutionPolicy Bypass -File installer\update-installed.ps1
$ErrorActionPreference = 'Continue'

$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'publish-installer'
$dst = 'C:\Program Files\Maridew Finance'
$log = Join-Path $PSScriptRoot 'update-copy.log'

if (-not (Test-Path $src)) { Write-Output "MISSING SOURCE: $src"; exit 1 }

# Copy only; never mirror, so the uninstaller (unins000.*) stays put.
robocopy $src $dst /E /NFL /NDL /NJH /NP /R:1 /W:1 /LOG:$log | Out-Null
$code = $LASTEXITCODE

$installed = Join-Path $dst 'wwwroot\index.html'
$hasFix = $false
if (Test-Path $installed) {
    $hasFix = Select-String -Path $installed -Pattern 'Paid from \(account\)' -Quiet
}
$srcDll = Join-Path $src 'MaridewFinance.dll'
$dstDll = Join-Path $dst 'MaridewFinance.dll'
$same = (Test-Path $dstDll) -and ((Get-Item $srcDll).Length -eq (Get-Item $dstDll).Length) -and
        ((Get-FileHash $srcDll).Hash -eq (Get-FileHash $dstDll).Hash)

Add-Content -Path $log -Value ""
Add-Content -Path $log -Value "robocopy exit code : $code (0-7 = success)"
Add-Content -Path $log -Value "loan fix in install: $hasFix"
Add-Content -Path $log -Value "MaridewFinance.dll matches publish: $same"

Write-Output "robocopy=$code fix=$hasFix dll=$same"
if ($code -ge 8 -or -not $hasFix -or -not $same) { exit 1 }
exit 0
