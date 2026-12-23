<#
.SYNOPSIS
  Cleanly uninstalls the RVCE_AlwaysOn_Watchdog Scheduled Task and optionally removes local data/credentials.
#>
[CmdletBinding()]
param(
    [switch]$DeleteData
)

$TaskName = "RVCE_AlwaysOn_Watchdog"
$AppDir = Join-Path $env:LOCALAPPDATA "RVCEAlwaysOn"

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'." -ForegroundColor Green
} else {
    Write-Host "Scheduled task '$TaskName' was not registered." -ForegroundColor Yellow
}

if ($DeleteData) {
    if (Test-Path $AppDir) {
        Remove-Item -Path $AppDir -Recurse -Force
        Write-Host "Deleted $AppDir (DPAPI creds, config, state, logs)." -ForegroundColor Green
    } else {
        Write-Host "No data directory found at $AppDir." -ForegroundColor Yellow
    }
} else {
    Write-Host "Kept $AppDir (use -DeleteData to remove DPAPI creds and logs)."
}
