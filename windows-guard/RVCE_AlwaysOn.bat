<# : batch-launcher
@echo off
setlocal
title RVCE Always-On Guard [Starting... Close this window to return to normal Wi-Fi]
color 0A
set "RVCE_BAT_PATH=%~f0"
set "RVCE_BAT_ARGS=%*"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$raw=[IO.File]::ReadAllText($env:RVCE_BAT_PATH,[Text.Encoding]::UTF8); $sb=[scriptblock]::Create($raw); & $sb"
set "RVCE_EXIT=%ERRORLEVEL%"
if /I not "%~1"=="--selftest" if /I not "%~1"=="--status" (
    echo.
    echo ============================================================================
    echo   RVCE Always-On Guard stopped. Your Wi-Fi and sleep are back to NORMAL.
    echo ============================================================================
    pause
)
exit /b %RVCE_EXIT%
#>

# ==============================================================================
#  RVCE Always-On Guard (Single-File Self-Contained Edition)
#  - Double-click from ANY network: connects to RVCE + authenticates Sophos
#  - Keeps PC awake while THIS black window is open (screen can still turn off)
#  - Disables QuickEdit so clicking inside the window never freezes the loop
#  - Close window (X or Ctrl+C) anytime -> instantly returns to normal Wi-Fi
#  - Zero Scheduled Tasks, zero permanent Wi-Fi/power changes, zero plaintext passwords
# ==============================================================================

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# --- Config ---
$TargetSsid          = "RVCE"
$InterfaceName       = "Wi-Fi"
$PortalBaseUrl       = "https://rvce-fw.rvce.edu.in:8090"
$LoopTickSeconds     = 15
$ProbeEverySeconds   = 30
$LiveEverySeconds    = 120   # Sophos liveReqTimeInJS = 180s
$DhcpRenewCooldownS  = 180
$MaxLogBytes         = 1048576
$BackoffSeconds      = @(15, 30, 60, 120, 180)

$AppDir    = Join-Path $env:LOCALAPPDATA "RVCEAlwaysOn"
$CredsPath = Join-Path $AppDir "creds.xml"
$LogPath   = Join-Path $AppDir "session_guard.log"

$PermanentAuthRegex = '(?i)invalid\s+(user\s*name|user|pass\s*word|pass|cred)|incorrect\s+(user\s*name|user|pass\s*word|pass|cred)|wrong\s+(user\s*name|user|pass\s*word|pass|cred)|bad\s+password|authentication\s+failed|login\s+failed|account\s+(is\s+|has\s+been\s+|was\s+)?(disabled|locked|expired|suspended)|not\s+registered|access\s+denied'
$TransientAuthRegex = '(?i)maximum\s+login\s+limit|limit\s+reached|already\s+logged\s+in|too\s+many\s+(sessions|requests|attempts|logins)|try\s+again|server\s+(busy|error|unavailable)|timed?\s*out|temporary|please\s+wait|network\s+error'

# Parse CLI flags forwarded by batch wrapper
$ArgLine     = if ($env:RVCE_BAT_ARGS) { $env:RVCE_BAT_ARGS.Trim() } else { "" }
$IsSelfTest  = $ArgLine -match '(?i)(^|\s)--selftest(\s|$)'
$IsStatus    = $ArgLine -match '(?i)(^|\s)--status(\s|$)'
$ForceReset  = $ArgLine -match '(?i)(^|\s)--reset-creds(\s|$)'

# --- Win32 Interop: Keep-Awake + Disable Console QuickEdit Freeze ---
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class RvceWin32 {
    public const uint ES_CONTINUOUS      = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;

    private const int  STD_INPUT_HANDLE       = -10;
    private const uint ENABLE_QUICK_EDIT_MODE = 0x0040;
    private const uint ENABLE_EXTENDED_FLAGS  = 0x0080;

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);

    public static bool DisableQuickEdit() {
        try {
            IntPtr hIn = GetStdHandle(STD_INPUT_HANDLE);
            uint mode;
            if (!GetConsoleMode(hIn, out mode)) return false;
            mode &= ~ENABLE_QUICK_EDIT_MODE;
            mode |= ENABLE_EXTENDED_FLAGS;
            return SetConsoleMode(hIn, mode);
        } catch {
            return false;
        }
    }
}
"@ -ErrorAction Stop

# --- Helpers ---
function Ensure-AppDir {
    if (-not (Test-Path $AppDir)) {
        New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
    }
    try {
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls $AppDir /inheritance:r /grant:r "${me}:(OI)(CI)F" 2>&1 | Out-Null
    } catch {}
}

function Write-GuardLog {
    param([string]$Level, [string]$Message, [string]$Color = "Gray", [switch]$Silent)
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $shortTs = (Get-Date).ToString("HH:mm:ss")
    $line = "[$ts] [$Level] $Message"
    try {
        if (-not (Test-Path $AppDir)) { New-Item -ItemType Directory -Path $AppDir -Force | Out-Null }
        if ((Test-Path $LogPath) -and ((Get-Item $LogPath).Length -gt $MaxLogBytes)) {
            $rot = "$LogPath.1"
            if (Test-Path $rot) { Remove-Item $rot -Force }
            Move-Item $LogPath $rot -Force
        }
        $sw = New-Object System.IO.StreamWriter($LogPath, $true, [System.Text.Encoding]::UTF8)
        $sw.WriteLine($line)
        $sw.Flush()
        $sw.Close()
    } catch {}
    if (-not $Silent) {
        try {
            Write-Host "[$shortTs] [$Level] $Message" -ForegroundColor $Color
        } catch {
            Write-Output "[$shortTs] [$Level] $Message"
        }
    }
}

function Set-GuardTitle {
    param([string]$Text)
    try { $Host.UI.RawUI.WindowTitle = $Text } catch {}
}

function Extract-XmlTagValue {
    param([string]$XmlText, [string]$TagName)
    if ([string]::IsNullOrWhiteSpace($XmlText)) { return "" }
    try {
        [xml]$doc = $XmlText
        $nodes = $doc.GetElementsByTagName($TagName)
        if ($nodes -and $nodes.Count -gt 0) {
            return [string]$nodes[0].InnerText
        }
    } catch {}
    $pattern = "<$TagName>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*</$TagName>"
    if ($XmlText -match $pattern) {
        if ($null -ne $Matches[1] -and $Matches[1] -ne "") { return $Matches[1].Trim() }
        if ($null -ne $Matches[2]) { return $Matches[2].Trim() }
    }
    return ""
}

function Classify-AuthMessage {
    param([string]$Message)
    if ([string]::IsNullOrWhiteSpace($Message)) { return "transient" }
    if ($Message -match $TransientAuthRegex) { return "transient" }
    if ($Message -match $PermanentAuthRegex) { return "permanent" }
    return "transient"
}

function Get-DpapiCredentials {
    if (-not (Test-Path $CredsPath)) { return $null }
    try {
        $cred = Import-Clixml -Path $CredsPath
        if ($cred -and $cred.UserName -and $cred.Password) { return $cred }
    } catch {
        Write-GuardLog "WARN" "Could not decrypt creds.xml: $($_.Exception.Message)" "Yellow"
    }
    return $null
}

function Save-DpapiCredentialsInteractive {
    Ensure-AppDir
    Write-Host ""
    Write-Host "  --- Sophos Portal Login Setup (Encrypted Locally via Windows DPAPI) ---" -ForegroundColor Cyan
    Write-Host "  Saved strictly to: $CredsPath" -ForegroundColor DarkGray
    Write-Host "  Only your Windows login can decrypt it. Never stored in plaintext." -ForegroundColor DarkGray
    Write-Host ""
    $user = ""
    while ([string]::IsNullOrWhiteSpace($user)) {
        $user = Read-Host "  Enter RVCE Sophos Username"
    }
    $secPass = Read-Host "  Enter RVCE Sophos Password (hidden)" -AsSecureString
    while ($secPass.Length -eq 0) {
        Write-Host "  Password cannot be empty." -ForegroundColor Yellow
        $secPass = Read-Host "  Enter RVCE Sophos Password (hidden)" -AsSecureString
    }
    $cred = New-Object System.Management.Automation.PSCredential($user.Trim(), $secPass)
    $cred | Export-Clixml -Path $CredsPath -Force
    try {
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls $CredsPath /inheritance:r /grant:r "${me}:F" 2>&1 | Out-Null
    } catch {}
    Write-Host "  [OK] Credentials encrypted & saved for $($cred.UserName)." -ForegroundColor Green
    Write-Host ""
    return $cred
}

function Get-WlanStatus {
    $out = (& netsh wlan show interfaces) 2>&1 | Out-String
    $res = [ordered]@{
        present = ($out -notmatch 'There is no wireless interface')
        state   = "disconnected"
        ssid    = ""
        bssid   = ""
        signal  = ""
        band    = ""
    }
    if ($out -match '(?m)^\s*State\s*:\s*(.+?)\s*$')    { $res.state  = $Matches[1].Trim().ToLower() }
    if ($out -match '(?m)^\s*SSID\s*:\s*(.+?)\s*$')     { $res.ssid   = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*AP BSSID\s*:\s*(.+?)\s*$') { $res.bssid  = $Matches[1].Trim() }
    elseif ($out -match '(?m)^\s*BSSID\s*:\s*(.+?)\s*$'){ $res.bssid  = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*Signal\s*:\s*(.+?)\s*$')   { $res.signal = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*Band\s*:\s*(.+?)\s*$')     { $res.band   = $Matches[1].Trim() }
    return [pscustomobject]$res
}

function Test-SsidVisible {
    param([string]$Ssid)
    $out = (& netsh wlan show networks) 2>&1 | Out-String
    $esc = [regex]::Escape($Ssid)
    return ($out -match "(?m)^SSID\s+\d+\s*:\s*$esc\s*$")
}

function Test-WlanProfileExists {
    param([string]$Ssid)
    $out = (& netsh wlan show profiles) 2>&1 | Out-String
    $esc = [regex]::Escape($Ssid)
    return ($out -match "(?m):\s*$esc\s*$")
}

function Get-IpAndGateway {
    $ip = ""
    $gw = ""
    try {
        $cfg = Get-NetIPConfiguration -InterfaceAlias $InterfaceName -ErrorAction SilentlyContinue
        if ($cfg) {
            if ($cfg.IPv4Address)        { $ip = [string]$cfg.IPv4Address[0].IPAddress }
            if ($cfg.IPv4DefaultGateway) { $gw = [string]$cfg.IPv4DefaultGateway[0].NextHop }
        }
    } catch {}
    return [pscustomobject]@{ ip = $ip; gateway = $gw }
}

function Invoke-HttpRawGet {
    param([string]$Url, [int]$TimeoutMs = 5000)
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = "GET"
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.AllowAutoRedirect = $false
    $req.KeepAlive = $false
    $req.UserAgent = "RVCE-AlwaysOn-Bat/1.0"
    $resp = $null
    try {
        $resp = $req.GetResponse()
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $sr.ReadToEnd()
        $sr.Close()
        return [pscustomobject]@{ ok = $true; statusCode = [int]$resp.StatusCode; location = [string]$resp.Headers["Location"]; body = $body; error = "" }
    } catch [System.Net.WebException] {
        $wex = $_.Exception
        if ($wex.Response) {
            $hr = $wex.Response
            $sr = New-Object System.IO.StreamReader($hr.GetResponseStream())
            $body = $sr.ReadToEnd()
            $sr.Close()
            $code = [int]$hr.StatusCode
            $loc  = [string]$hr.Headers["Location"]
            $hr.Close()
            return [pscustomobject]@{ ok = $true; statusCode = $code; location = $loc; body = $body; error = "" }
        }
        return [pscustomobject]@{ ok = $false; statusCode = 0; location = ""; body = ""; error = $wex.Message }
    } catch {
        return [pscustomobject]@{ ok = $false; statusCode = 0; location = ""; body = ""; error = $_.Exception.Message }
    } finally {
        if ($resp) { $resp.Close() }
    }
}

function Test-InternetConnectivity {
    $p1 = Invoke-HttpRawGet -Url "http://connectivitycheck.gstatic.com/generate_204" -TimeoutMs 5000
    if ($p1.ok) {
        if ($p1.statusCode -eq 204) {
            return [pscustomobject]@{ status = "ONLINE"; detail = "gstatic 204 OK" }
        }
        if ($p1.statusCode -in @(301, 302, 303, 307, 308) -or ($p1.statusCode -eq 200 -and $p1.body.Length -gt 0)) {
            return [pscustomobject]@{ status = "CAPTIVE_PORTAL"; detail = "gstatic intercepted (HTTP $($p1.statusCode))" }
        }
    }

    $p2 = Invoke-HttpRawGet -Url "http://www.msftconnecttest.com/connecttest.txt" -TimeoutMs 5000
    if ($p2.ok) {
        if ($p2.statusCode -eq 200 -and $p2.body.Trim() -eq "Microsoft Connect Test") {
            return [pscustomobject]@{ status = "ONLINE"; detail = "msftconnecttest OK" }
        }
        if ($p2.statusCode -in @(301, 302, 303, 307, 308) -or ($p2.statusCode -eq 200 -and $p2.body.Trim() -ne "Microsoft Connect Test")) {
            return [pscustomobject]@{ status = "CAPTIVE_PORTAL"; detail = "msftconnecttest intercepted (HTTP $($p2.statusCode))" }
        }
    }

    $err = if ($p1.error) { $p1.error } else { $p2.error }
    return [pscustomobject]@{ status = "OFFLINE"; detail = "Probes unreachable ($err)" }
}

function Invoke-SophosLive {
    param([string]$BaseUrl, [string]$Username)
    $escapedLower = $Username.Replace("'", "''").ToLower()
    $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $url = "$BaseUrl/live?mode=192&username=$([System.Uri]::EscapeDataString($escapedLower))&a=$ts&producttype=0"
    $resp = Invoke-HttpRawGet -Url $url -TimeoutMs 5000
    if (-not $resp.ok -or $resp.statusCode -ne 200) {
        return [pscustomobject]@{ ok = $false; ack = "error"; message = "HTTP $($resp.statusCode) $($resp.error)" }
    }
    $ack = (Extract-XmlTagValue -XmlText $resp.body -TagName "ack").Trim().ToLower()
    $msg = (Extract-XmlTagValue -XmlText $resp.body -TagName "livemessage").Trim()
    return [pscustomobject]@{ ok = $true; ack = $ack; message = $msg }
}

function Invoke-SophosLogin {
    param([string]$BaseUrl, [System.Management.Automation.PSCredential]$Cred)
    $escapedUser = $Cred.UserName.Replace("'", "''")
    $bstr = [IntPtr]::Zero
    try {
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Cred.Password)
        $plainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
        $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $body = "mode=191&username=$([System.Uri]::EscapeDataString($escapedUser))&password=$([System.Uri]::EscapeDataString($plainPass))&a=$ts&producttype=0"
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)

        $req = [System.Net.HttpWebRequest]::Create("$BaseUrl/login.xml")
        $req.Method = "POST"
        $req.ContentType = "application/x-www-form-urlencoded"
        $req.ContentLength = $bytes.Length
        $req.Timeout = 7000
        $req.ReadWriteTimeout = 7000
        $req.KeepAlive = $false
        $rs = $req.GetRequestStream()
        $rs.Write($bytes, 0, $bytes.Length)
        $rs.Close()

        $resp = $req.GetResponse()
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $xml = $sr.ReadToEnd()
        $sr.Close()
        $resp.Close()

        $status = (Extract-XmlTagValue -XmlText $xml -TagName "status").Trim().ToUpper()
        $msg    = (Extract-XmlTagValue -XmlText $xml -TagName "message").Trim()
        return [pscustomobject]@{ ok = $true; status = $status; message = $msg }
    } catch {
        return [pscustomobject]@{ ok = $false; status = "ERROR"; message = $_.Exception.Message }
    } finally {
        if ($bstr -ne [IntPtr]::Zero) {
            [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
        $plainPass = $null
        $body = $null
    }
}

function Open-EdgePortalFallback {
    param([string]$BaseUrl)
    $edgePath = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    if (-not (Test-Path $edgePath)) { $edgePath = "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe" }
    if (Test-Path $edgePath) {
        Start-Process -FilePath $edgePath -ArgumentList "$BaseUrl/httpclient.html" | Out-Null
        Write-GuardLog "INFO" "Opened Edge to $BaseUrl/httpclient.html for interactive challenge." "Yellow"
    }
}

# --- Read-Only Self-Test / Status Mode ---
if ($IsSelfTest -or $IsStatus) {
    $qeOk = [RvceWin32]::DisableQuickEdit()
    $prevExec = [RvceWin32]::SetThreadExecutionState([RvceWin32]::ES_CONTINUOUS -bor [RvceWin32]::ES_SYSTEM_REQUIRED)
    $keepAwakeOk = ($prevExec -ne 0)
    [void][RvceWin32]::SetThreadExecutionState([RvceWin32]::ES_CONTINUOUS)

    $wlan = Get-WlanStatus
    $ipInfo = Get-IpAndGateway
    $probe = Test-InternetConnectivity
    $live = Invoke-SophosLive -BaseUrl $PortalBaseUrl -Username "__probe_check__"
    $credSaved = Test-Path $CredsPath
    $profileExists = Test-WlanProfileExists -Ssid $TargetSsid
    $rvceVisible = ($wlan.ssid -eq $TargetSsid) -or (Test-SsidVisible -Ssid $TargetSsid)

    Write-Output "SELFTEST | QuickEditDisabled=$qeOk | KeepAwakeAPI=$keepAwakeOk | WlanProfileRVCE=$profileExists | RvceVisible=$rvceVisible"
    Write-Output "NETWORK  | State=$($wlan.state) | SSID=$($wlan.ssid) | Signal=$($wlan.signal) | Band=$($wlan.band) | IP=$($ipInfo.ip) | GW=$($ipInfo.gateway)"
    Write-Output "PROBES   | Internet=$($probe.status) ($($probe.detail)) | SophosLiveAck=$($live.ack) | DpapiCredsSaved=$credSaved"
    exit 0
}

# --- Single-Instance Mutex (prevents 2 black windows fighting each other) ---
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($false, "Local\RVCE_AlwaysOn_Bat_Mutex", [ref]$createdNew)
$hasHandle = $false
$exitCode = 0

try {
    try {
        $hasHandle = $mutex.WaitOne(0, $false)
    } catch [System.Threading.AbandonedMutexException] {
        $hasHandle = $true
    }
    if (-not $hasHandle) {
        Write-Host ""
        Write-Host "  [!] RVCE Always-On Guard is already running in another black window!" -ForegroundColor Yellow
        Write-Host "  Close that window first if you want to restart." -ForegroundColor Gray
        exit 0
    }

    # --- Activate Window Guardrails (released automatically when window closes!) ---
    $qeDisabled = [RvceWin32]::DisableQuickEdit()
    $execResult = [RvceWin32]::SetThreadExecutionState([RvceWin32]::ES_CONTINUOUS -bor [RvceWin32]::ES_SYSTEM_REQUIRED)
    $keepAwakeActive = ($execResult -ne 0)

    Clear-Host
    Write-Host "============================================================================" -ForegroundColor Green
    Write-Host "              RVCE ALWAYS-ON GUARD  [SESSION MODE ACTIVE]                   " -ForegroundColor Green
    Write-Host "============================================================================" -ForegroundColor Green
    Write-Host "  Target Wi-Fi   : $TargetSsid ($InterfaceName)  |  Portal: $PortalBaseUrl"
    Write-Host "  Keep-Awake     : $keepAwakeActive (PC stays awake; screen can still sleep)"
    Write-Host "  QuickEdit Lock : $qeDisabled (safe to click window without freezing)"
    Write-Host "  Log File       : $LogPath"
    Write-Host "----------------------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "  >> CLOSE THIS WINDOW (X or Ctrl+C) ANYTIME TO RETURN TO NORMAL WI-FI <<   " -ForegroundColor Yellow
    Write-Host "============================================================================" -ForegroundColor Green
    Write-Host ""

    if (-not (Test-WlanProfileExists -Ssid $TargetSsid)) {
        Write-GuardLog "WARN" "Windows Wi-Fi profile '$TargetSsid' not found yet. Connect to '$TargetSsid' once via Windows Wi-Fi tray first." "Yellow"
    }

    # --- Credentials Setup / Reuse ---
    $cred = if ($ForceReset) { $null } else { Get-DpapiCredentials }
    if ($cred) {
        Write-Host "  Saved DPAPI credentials found for: $($cred.UserName)" -ForegroundColor Cyan
        Write-Host "  Press [R] within 4 seconds to change username/password, or wait to start..." -ForegroundColor DarkGray
        $deadline = (Get-Date).AddSeconds(4)
        while ((Get-Date) -lt $deadline) {
            try {
                if ([Console]::KeyAvailable) {
                    $k = [Console]::ReadKey($true)
                    if ($k.Key -eq [ConsoleKey]::R) {
                        $cred = Save-DpapiCredentialsInteractive
                        break
                    } else {
                        break
                    }
                }
            } catch { break }
            Start-Sleep -Milliseconds 150
        }
    } else {
        $cred = Save-DpapiCredentialsInteractive
    }

    Write-GuardLog "INFO" "Session Guard STARTED for '$($cred.UserName)' -> $TargetSsid (close window to return to normal Wi-Fi)." "Green"

    # --- Main Self-Healing Loop ---
    $lastProbeAt      = [DateTimeOffset]::MinValue
    $lastLiveAt       = [DateTimeOffset]::MinValue
    $lastDhcpRenewAt  = [DateTimeOffset]::MinValue
    $lastEdgeOpenAt   = [DateTimeOffset]::MinValue
    $lastHeartbeatAt  = [DateTimeOffset]::MinValue
    $nextRetryAt      = [DateTimeOffset]::MinValue
    $lastProbeStatus  = "INIT"
    $lastProbeDetail  = ""
    $lastLiveAck      = ""
    $consecutiveL1    = 0
    $consecutiveAuth  = 0
    $reconnectCount   = 0
    $authLockedOut    = $false
    $startTime        = Get-Date
    $forceProbeNow    = $true

    while ($true) {
        $now = [DateTimeOffset]::UtcNow
        $wlan = Get-WlanStatus

        # --- Layer 1: Wi-Fi Association ---
        if (-not $wlan.present) {
            Set-GuardTitle "[RVCE NO-WIFI] No wireless adapter | Close = Normal"
            Write-GuardLog "WARN" "No wireless interface detected (Airplane mode or adapter disabled)." "Yellow"
            Start-Sleep -Seconds $LoopTickSeconds
            continue
        }

        $needConnect = $false
        if ($wlan.state -in @("associating", "authenticating", "discovering")) {
            Write-GuardLog "INFO" "Wi-Fi handshake in progress (state=$($wlan.state)). Waiting for Windows 802.1X..." "Cyan"
            for ($w = 0; $w -lt 5; $w++) {
                Start-Sleep -Seconds 2
                $wlan = Get-WlanStatus
                if ($wlan.state -eq "connected") { break }
            }
        }

        if ($wlan.state -ne "connected") {
            $needConnect = $true
            Write-GuardLog "WARN" "Wi-Fi disconnected (state=$($wlan.state)). Connecting to '$TargetSsid'..." "Yellow"
        } elseif ($wlan.ssid -ne $TargetSsid) {
            if (Test-SsidVisible -Ssid $TargetSsid) {
                $needConnect = $true
                Write-GuardLog "WARN" "Currently on '$($wlan.ssid)' and '$TargetSsid' is visible. Switching to '$TargetSsid'..." "Yellow"
            } else {
                Set-GuardTitle "[RVCE SEARCHING] On '$($wlan.ssid)' (RVCE not in range) | Close = Normal"
                Write-GuardLog "INFO" "On '$($wlan.ssid)'; '$TargetSsid' not broadcasting yet. Retrying in ${LoopTickSeconds}s..." "DarkYellow"
                Start-Sleep -Seconds $LoopTickSeconds
                continue
            }
        }

        if ($needConnect) {
            Set-GuardTitle "[RVCE CONNECTING...] Switching to $TargetSsid | Close = Normal"
            & netsh wlan connect name="$TargetSsid" interface="$InterfaceName" 2>&1 | Out-Null
            $ok = $false
            for ($i = 0; $i -lt 6; $i++) {
                Start-Sleep -Seconds 2
                $wlan = Get-WlanStatus
                if ($wlan.state -eq "connected" -and $wlan.ssid -eq $TargetSsid) {
                    $ok = $true
                    break
                }
            }
            if ($ok) {
                $consecutiveL1 = 0
                $forceProbeNow = $true
                & ipconfig /flushdns 2>&1 | Out-Null
                Write-GuardLog "INFO" "Layer 1 CONNECTED to '$TargetSsid' (Signal=$($wlan.signal), Band=$($wlan.band)). DNS cache flushed." "Green"
            } else {
                $consecutiveL1++
                Write-GuardLog "WARN" "Layer 1 connect to '$TargetSsid' failed (attempt #$consecutiveL1). Will retry in ${LoopTickSeconds}s." "Yellow"
                if ($consecutiveL1 -eq 4) {
                    Write-GuardLog "WARN" "Tip: If Windows PEAP/802.1X cache expired, click '$TargetSsid' once in Wi-Fi tray with Connect Automatically checked." "DarkYellow"
                }
                Set-GuardTitle "[RVCE RETRY L1 #$consecutiveL1] Waiting for $TargetSsid | Close = Normal"
                Start-Sleep -Seconds $LoopTickSeconds
                continue
            }
        } else {
            $consecutiveL1 = 0
        }

        # --- Layer 1.5: DHCP / IPv4 / Gateway Check (wait briefly after boot/reconnect) ---
        $ipInfo = Get-IpAndGateway
        if ([string]::IsNullOrEmpty($ipInfo.ip) -or $ipInfo.ip -like "169.254.*" -or [string]::IsNullOrEmpty($ipInfo.gateway)) {
            for ($d = 0; $d -lt 4; $d++) {
                Start-Sleep -Seconds 2
                $ipInfo = Get-IpAndGateway
                if (-not [string]::IsNullOrEmpty($ipInfo.ip) -and $ipInfo.ip -notlike "169.254.*" -and -not [string]::IsNullOrEmpty($ipInfo.gateway)) {
                    break
                }
            }
        }
        if ([string]::IsNullOrEmpty($ipInfo.ip) -or $ipInfo.ip -like "169.254.*" -or [string]::IsNullOrEmpty($ipInfo.gateway)) {
            Write-GuardLog "WARN" "Waiting for valid DHCP IP/Gateway (ip=$($ipInfo.ip), gw=$($ipInfo.gateway))." "Yellow"
            if (($now - $lastDhcpRenewAt).TotalSeconds -ge $DhcpRenewCooldownS) {
                & ipconfig /renew "$InterfaceName" 2>&1 | Out-Null
                $lastDhcpRenewAt = $now
                $ipInfo = Get-IpAndGateway
                Write-GuardLog "INFO" "DHCP renew finished (ip=$($ipInfo.ip), gw=$($ipInfo.gateway))." "Cyan"
            }
            $forceProbeNow = $true
        }

        # --- Layer 2a: Internet Connectivity Probe ---
        if ($forceProbeNow -or (($now - $lastProbeAt).TotalSeconds -ge $ProbeEverySeconds)) {
            $probe = Test-InternetConnectivity
            $prevProbe = $lastProbeStatus
            $lastProbeStatus = $probe.status
            $lastProbeDetail = $probe.detail
            $lastProbeAt = $now
            if ($prevProbe -ne $lastProbeStatus -and $prevProbe -ne "INIT") {
                $pCol = if ($lastProbeStatus -eq "ONLINE") { "Green" } else { "Yellow" }
                Write-GuardLog "INFO" "Internet state changed: $prevProbe -> $lastProbeStatus ($lastProbeDetail)" $pCol
            }
        }

        # --- Layer 2b: Sophos /live Check (every 120s, < 180s timer) ---
        if ($forceProbeNow -or (($now - $lastLiveAt).TotalSeconds -ge $LiveEverySeconds) -or $lastProbeStatus -eq "CAPTIVE_PORTAL") {
            $liveRes = Invoke-SophosLive -BaseUrl $PortalBaseUrl -Username $cred.UserName
            $lastLiveAck = $liveRes.ack
            $lastLiveAt = $now
        }
        $forceProbeNow = $false

        # --- Layer 2c: Re-Authenticate When Needed ---
        $needsLogin = (
            $lastProbeStatus -eq "CAPTIVE_PORTAL" -or
            $lastLiveAck -eq "nack" -or
            $lastLiveAck -eq "login_again"
        )

        if ($needsLogin) {
            if ($authLockedOut) {
                Set-GuardTitle "[RVCE AUTH ERROR] Invalid password - press R | Close = Normal"
                Write-Host "  Press [R] to re-enter password, or close window (X) to exit." -ForegroundColor Red
                try {
                    if ([Console]::KeyAvailable) {
                        $k = [Console]::ReadKey($true)
                        if ($k.Key -eq [ConsoleKey]::R) {
                            $cred = Save-DpapiCredentialsInteractive
                            $authLockedOut = $false
                            $consecutiveAuth = 0
                            $nextRetryAt = [DateTimeOffset]::MinValue
                            $forceProbeNow = $true
                            continue
                        }
                    }
                } catch {}
                Start-Sleep -Seconds 5
                continue
            }

            if ($now -ge $nextRetryAt) {
                Set-GuardTitle "[RVCE AUTH...] Logging into Sophos | Close = Normal"
                Write-GuardLog "INFO" "Re-authenticating Sophos ($lastProbeStatus / live=$lastLiveAck)..." "Cyan"
                $loginRes = Invoke-SophosLogin -BaseUrl $PortalBaseUrl -Cred $cred

                if ($loginRes.status -eq "LIVE") {
                    Start-Sleep -Seconds 1
                    $verify = Test-InternetConnectivity
                    $lastProbeStatus = $verify.status
                    $lastProbeDetail = $verify.detail
                    $lastProbeAt = [DateTimeOffset]::UtcNow
                    $consecutiveAuth = 0
                    $nextRetryAt = [DateTimeOffset]::MinValue
                    $reconnectCount++
                    Write-GuardLog "INFO" "RECONNECTED #$reconnectCount! Sophos LIVE ($($loginRes.message)) | Internet=$($verify.status)" "Green"
                } elseif ($loginRes.status -eq "CHALLENGE") {
                    $nextRetryAt = $now.AddSeconds(120)
                    Write-GuardLog "WARN" "Sophos requested interactive challenge: $($loginRes.message)" "Yellow"
                    if (($now - $lastEdgeOpenAt).TotalMinutes -ge 5) {
                        Open-EdgePortalFallback -BaseUrl $PortalBaseUrl
                        $lastEdgeOpenAt = $now
                    }
                } else {
                    $kind = Classify-AuthMessage -Message $loginRes.message
                    if ($kind -eq "permanent") {
                        $authLockedOut = $true
                        $consecutiveAuth = 0
                        try { [Console]::Beep(600, 300) } catch {}
                        Write-GuardLog "ERROR" "PERMANENT AUTH ERROR: $($loginRes.message). Stopped auto-retry to protect your account! Press [R] to update password." "Red"
                    } else {
                        $consecutiveAuth++
                        $idx = [Math]::Min($consecutiveAuth - 1, $BackoffSeconds.Count - 1)
                        $delaySec = $BackoffSeconds[$idx]
                        $nextRetryAt = $now.AddSeconds($delaySec)
                        Write-GuardLog "WARN" "Transient portal error #$consecutiveAuth ($($loginRes.message)). Retrying in ${delaySec}s..." "Yellow"
                    }
                }
            } else {
                $waitLeft = [Math]::Ceiling(($nextRetryAt - $now).TotalSeconds)
                Set-GuardTitle "[RVCE RETRY in ${waitLeft}s] Transient backoff | Close = Normal"
            }
        } else {
            if ($lastProbeStatus -eq "ONLINE") {
                $consecutiveAuth = 0
                $nextRetryAt = [DateTimeOffset]::MinValue
                $uptime = ((Get-Date) - $startTime).ToString("d\.hh\:mm")
                Set-GuardTitle "[RVCE OK $($wlan.signal)] Up $uptime | Reconnects:$reconnectCount | Close = Normal"
                if (($now - $lastHeartbeatAt).TotalSeconds -ge 120) {
                    Write-GuardLog "OK" "RVCE $($wlan.signal) ($($wlan.band)) | IP=$($ipInfo.ip) | $lastProbeDetail | Sophos=$lastLiveAck | Reconnects=$reconnectCount | Up=$uptime" "Green"
                    $lastHeartbeatAt = $now
                }
            } else {
                Set-GuardTitle "[RVCE OFFLINE] Retrying probes... | Close = Normal"
                Write-GuardLog "WARN" "On '$TargetSsid' ($($wlan.signal)) but internet probe OFFLINE ($lastProbeDetail). Retrying..." "Yellow"
            }
        }

        Start-Sleep -Seconds $LoopTickSeconds
    }
} finally {
    # Immediately restore normal PC sleep behavior & release mutex on ANY exit / Ctrl+C
    [void][RvceWin32]::SetThreadExecutionState([RvceWin32]::ES_CONTINUOUS)
    if ($hasHandle) {
        try { $mutex.ReleaseMutex() } catch {}
    }
    $mutex.Dispose()
}

exit $exitCode
