<#
.SYNOPSIS
  Interactive local setup for RVCE_AlwaysOn_Watchdog.
  Encrypts Sophos credentials with Windows DPAPI (per-user ACL only) and registers a 2-minute Scheduled Task.
#>
[CmdletBinding()]
param(
    [switch]$SkipCredentials,
    [switch]$DisablePreferSsid,
    [switch]$DisableEdgeFallback,
    [int]$IntervalMinutes = 2,
    [string]$Ssid = "RVCE",
    [string]$PortalBaseUrl = "https://rvce-fw.rvce.edu.in:8090"
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$WatchdogScript = Join-Path $ScriptDir "rvce_watchdog.ps1"
$AppDir = Join-Path $env:LOCALAPPDATA "RVCEAlwaysOn"
$CredsPath = Join-Path $AppDir "creds.xml"
$ConfigPath = Join-Path $AppDir "config.json"
$StatePath = Join-Path $AppDir "state.json"
$TaskName = "RVCE_AlwaysOn_Watchdog"

if (-not (Test-Path $WatchdogScript)) {
    throw "rvce_watchdog.ps1 not found at $WatchdogScript"
}

if (-not (Test-Path $AppDir)) {
    New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
}

# Lock down AppDir to current user only
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $AppDir /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" | Out-Null

# 1. Optional DPAPI credentials
if (-not $SkipCredentials) {
    Write-Host "`n=== Step 1: Sophos Captive Portal Credentials (DPAPI Encrypted) ===" -ForegroundColor Cyan
    Write-Host "Credentials are encrypted with your Windows login and stored ONLY in:"
    Write-Host "  $CredsPath"
    $ans = Read-Host "Save/update Sophos credentials now? (Y/N)"
    if ($ans -match '^[Yy]') {
        $user = Read-Host "Enter RVCE Sophos Username"
        $secPass = Read-Host "Enter RVCE Sophos Password" -AsSecureString
        if ([string]::IsNullOrWhiteSpace($user)) {
            throw "Username cannot be empty."
        }
        $cred = New-Object System.Management.Automation.PSCredential($user.Trim(), $secPass)
        $cred | Export-Clixml -Path $CredsPath -Force
        & icacls $CredsPath /inheritance:r /grant:r "${currentUser}:F" | Out-Null
        Write-Host "Saved DPAPI-encrypted creds.xml (locked to $currentUser)." -ForegroundColor Green

        # Clear any previous auth lockout
        if (Test-Path $StatePath) {
            try {
                $st = Get-Content $StatePath -Raw | ConvertFrom-Json
                $st.authLockedOut = $false
                $st.consecutiveAuthFailures = 0
                $st.nextRetryAfterUtc = ""
                $st | ConvertTo-Json -Depth 6 | Set-Content -Path $StatePath -Encoding UTF8
            } catch {}
        }
    }
}

# 2. Save config.json
$IntervalMinutes = [Math]::Max(1, [Math]::Min(15, $IntervalMinutes))
$config = [ordered]@{
    ssid                    = $Ssid
    interfaceName           = "Wi-Fi"
    portalBaseUrl           = $PortalBaseUrl.TrimEnd("/")
    preferSsidOnlyIfVisible = (-not [bool]$DisablePreferSsid)
    openEdgeFallback        = (-not [bool]$DisableEdgeFallback)
    allowAdapterBounce      = $false
}
$config | ConvertTo-Json -Depth 4 | Set-Content -Path $ConfigPath -Encoding UTF8
Write-Host "`nSaved config to $ConfigPath" -ForegroundColor Green

# 3. Register Scheduled Task (At Logon + Every N minutes indefinitely, AC + Battery)
Write-Host "`n=== Step 2: Registering Windows Scheduled Task '$TaskName' ===" -ForegroundColor Cyan
$arg = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchdogScript`" -Mode RunOnce"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn
$triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($triggerLogon, $triggerRepeat) `
    -Settings $settings -Principal $principal -Description "Self-healing Layer 1 (RVCE Wi-Fi) + Layer 2 (Sophos portal) watchdog" -Force | Out-Null

Write-Host "Registered '$TaskName' (runs at logon + every $IntervalMinutes min on AC and battery)." -ForegroundColor Green

# 4. Run safe read-only TestProbe right away
Write-Host "`n=== Step 3: Live Read-Only Verification ===" -ForegroundColor Cyan
& $WatchdogScript -Mode TestProbe

Write-Host "`n=== Optional 4-Day Hardening Checklist ===" -ForegroundColor Yellow
Write-Host "1. Edge Sleeping Tabs: edge://settings/system -> add 'rvce-fw.rvce.edu.in' under 'Never put these sites to sleep'."
Write-Host "2. Keep laptop plugged into AC power for 4-day runs (AC Sleep/Hibernate are already set to Never)."
Write-Host "3. Disable 'Allow the computer to turn off this device to save power' on Intel Wi-Fi 6E AX211 in Device Manager."
Write-Host "4. Optional (before 4-day run): turn off 'Connect automatically' on phone hotspot profiles so Windows stays on RVCE."
Write-Host "5. Check live status anytime: & '$WatchdogScript' -Mode Status"
Write-Host "6. Remove anytime: & '$(Join-Path $ScriptDir "uninstall_rvce_watchdog.ps1")' -DeleteData"
