<#
.SYNOPSIS
  Independent, browser-free, zero-deadlock RVCE Wi-Fi + Sophos Watchdog (Windows PowerShell 5.1+).
  Layer 1: Windows WLAN AutoConfig (802.1X PEAP) check + auto-reconnect + DHCP renewal.
  Layer 2: Strict-TLS Sophos /live check + HTTP 204 / Microsoft Connect Test body verification + login.xml auto-reauth.
  Credentials are read ONLY from DPAPI-encrypted per-user creds.xml (never plaintext).
#>
[CmdletBinding()]
param(
    [ValidateSet("RunOnce", "DryRun", "Status", "TestProbe")]
    [string]$Mode = "RunOnce",
    [string]$Ssid = "RVCE",
    [string]$InterfaceName = "Wi-Fi",
    [string]$PortalBaseUrl = "https://rvce-fw.rvce.edu.in:8090",
    [switch]$PreferSsidOnlyIfVisible,
    [switch]$OpenEdgeFallback,
    [switch]$AllowAdapterBounce
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$AppDir = Join-Path $env:LOCALAPPDATA "RVCEAlwaysOn"
$ConfigPath = Join-Path $AppDir "config.json"
$StatePath = Join-Path $AppDir "state.json"
$CredsPath = Join-Path $AppDir "creds.xml"
$LogPath = Join-Path $AppDir "watchdog.log"
$MaxLogBytes = 1048576

$PermanentAuthRegex = '(?i)invalid\s+(user\s*name|user|pass\s*word|pass|cred)|incorrect\s+(user\s*name|user|pass\s*word|pass|cred)|wrong\s+(user\s*name|user|pass\s*word|pass|cred)|bad\s+password|authentication\s+failed|login\s+failed|account\s+(is\s+|has\s+been\s+|was\s+)?(disabled|locked|expired|suspended)|not\s+registered|access\s+denied'
$TransientAuthRegex = '(?i)maximum\s+login\s+limit|limit\s+reached|already\s+logged\s+in|too\s+many\s+(sessions|requests|attempts|logins)|try\s+again|server\s+(busy|error|unavailable)|timed?\s*out|temporary|please\s+wait|network\s+error'
$BackoffSeconds = @(15, 30, 60, 120, 180)

function Ensure-AppDir {
    if (-not (Test-Path $AppDir)) {
        New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
    }
}

function Write-WatchdogLog {
    param([string]$Level, [string]$Message)
    try {
        Ensure-AppDir
        if ((Test-Path $LogPath) -and ((Get-Item $LogPath).Length -gt $MaxLogBytes)) {
            $rotPath = "$LogPath.1"
            if (Test-Path $rotPath) { Remove-Item $rotPath -Force }
            Move-Item $LogPath $rotPath -Force
        }
        $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        $line = "[$ts] [$Level] $Message"
        $sw = New-Object System.IO.StreamWriter($LogPath, $true, [System.Text.Encoding]::UTF8)
        $sw.WriteLine($line)
        $sw.Flush()
        $sw.Close()
        if ($Mode -ne "RunOnce") {
            Write-Output $line
        }
    } catch {
        if ($Mode -ne "RunOnce") {
            Write-Output "[LOG_ERR] $Message"
        }
    }
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return $null }
    try {
        return Get-Content -Path $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return $null
    }
}

function Write-AtomicJson {
    param([string]$Path, $Object)
    Ensure-AppDir
    $tmp = "$Path.tmp"
    $json = $Object | ConvertTo-Json -Depth 6
    $fs = New-Object System.IO.FileStream($tmp, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $fs.Write($bytes, 0, $bytes.Length)
    $fs.Flush($true)
    $fs.Close()
    if (Test-Path $Path) {
        Move-Item -Path $tmp -Destination $Path -Force
    } else {
        Rename-Item -Path $tmp -NewName (Split-Path $Path -Leaf) -Force
    }
}

function Load-EffectiveConfig {
    $fileCfg = Read-JsonFile -Path $ConfigPath
    $cfg = [ordered]@{
        ssid                    = $Ssid
        interfaceName           = $InterfaceName
        portalBaseUrl           = $PortalBaseUrl.TrimEnd("/")
        preferSsidOnlyIfVisible = [bool]$PreferSsidOnlyIfVisible
        openEdgeFallback        = [bool]$OpenEdgeFallback
        allowAdapterBounce      = [bool]$AllowAdapterBounce
    }
    if ($fileCfg) {
        if ($fileCfg.ssid -and -not $PSBoundParameters.ContainsKey("Ssid")) { $cfg.ssid = [string]$fileCfg.ssid }
        if ($fileCfg.interfaceName -and -not $PSBoundParameters.ContainsKey("InterfaceName")) { $cfg.interfaceName = [string]$fileCfg.interfaceName }
        if ($fileCfg.portalBaseUrl -and -not $PSBoundParameters.ContainsKey("PortalBaseUrl")) { $cfg.portalBaseUrl = ([string]$fileCfg.portalBaseUrl).TrimEnd("/") }
        if ($null -ne $fileCfg.preferSsidOnlyIfVisible -and -not $PSBoundParameters.ContainsKey("PreferSsidOnlyIfVisible")) { $cfg.preferSsidOnlyIfVisible = [bool]$fileCfg.preferSsidOnlyIfVisible }
        if ($null -ne $fileCfg.openEdgeFallback -and -not $PSBoundParameters.ContainsKey("OpenEdgeFallback")) { $cfg.openEdgeFallback = [bool]$fileCfg.openEdgeFallback }
        if ($null -ne $fileCfg.allowAdapterBounce -and -not $PSBoundParameters.ContainsKey("AllowAdapterBounce")) { $cfg.allowAdapterBounce = [bool]$fileCfg.allowAdapterBounce }
    }
    return [pscustomobject]$cfg
}

function Load-State {
    $raw = Read-JsonFile -Path $StatePath
    $state = [ordered]@{
        lastRunUtc               = ""
        lastStatus               = "INIT"
        lastDetail               = ""
        lastSsid                 = ""
        lastSignal               = ""
        lastIp                   = ""
        lastAck                  = ""
        internetProbe            = ""
        consecutiveL1Failures    = 0
        consecutiveAuthFailures  = 0
        authLockedOut            = $false
        nextRetryAfterUtc        = ""
        lastDhcpRenewUtc         = ""
        lastEdgeOpenUtc          = ""
        reconnectCount           = 0
    }
    if ($raw) {
        foreach ($prop in $raw.PSObject.Properties) {
            if ($state.Contains($prop.Name)) {
                $state[$prop.Name] = $prop.Value
            }
        }
    }
    return $state
}

function Get-WlanStatus {
    param([string]$Iface)
    $out = (& netsh wlan show interfaces) 2>&1 | Out-String
    $result = [ordered]@{
        state  = "unknown"
        ssid   = ""
        bssid  = ""
        signal = ""
        band   = ""
        raw    = $out
    }
    if ($out -match '(?m)^\s*State\s*:\s*(.+?)\s*$') { $result.state = $Matches[1].Trim().ToLower() }
    if ($out -match '(?m)^\s*SSID\s*:\s*(.+?)\s*$') { $result.ssid = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*AP BSSID\s*:\s*(.+?)\s*$') { $result.bssid = $Matches[1].Trim() }
    elseif ($out -match '(?m)^\s*BSSID\s*:\s*(.+?)\s*$') { $result.bssid = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*Signal\s*:\s*(.+?)\s*$') { $result.signal = $Matches[1].Trim() }
    if ($out -match '(?m)^\s*Band\s*:\s*(.+?)\s*$') { $result.band = $Matches[1].Trim() }
    return [pscustomobject]$result
}

function Test-SsidVisible {
    param([string]$TargetSsid)
    $out = (& netsh wlan show networks) 2>&1 | Out-String
    $escaped = [regex]::Escape($TargetSsid)
    return ($out -match "(?m)^SSID\s+\d+\s*:\s*$escaped\s*$")
}

function Get-IpAndGateway {
    param([string]$Iface)
    $ip = ""
    $gw = ""
    try {
        $cfg = Get-NetIPConfiguration -InterfaceAlias $Iface -ErrorAction SilentlyContinue
        if ($cfg) {
            if ($cfg.IPv4Address) { $ip = [string]$cfg.IPv4Address[0].IPAddress }
            if ($cfg.IPv4DefaultGateway) { $gw = [string]$cfg.IPv4DefaultGateway[0].NextHop }
        }
    } catch {}
    return [pscustomobject]@{ ip = $ip; gateway = $gw }
}

function Test-IsAdmin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-HttpRawGet {
    param([string]$Url, [int]$TimeoutMs = 5000)
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = "GET"
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.AllowAutoRedirect = $false
    $req.KeepAlive = $false
    $req.UserAgent = "RVCE-AlwaysOn-Watchdog/1.0"
    $resp = $null
    try {
        $resp = $req.GetResponse()
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $sr.ReadToEnd()
        $sr.Close()
        return [pscustomobject]@{
            ok         = $true
            statusCode = [int]$resp.StatusCode
            location   = [string]$resp.Headers["Location"]
            body       = $body
            error      = ""
        }
    } catch [System.Net.WebException] {
        $wex = $_.Exception
        if ($wex.Response) {
            $httpResp = $wex.Response
            $sr = New-Object System.IO.StreamReader($httpResp.GetResponseStream())
            $body = $sr.ReadToEnd()
            $sr.Close()
            $code = [int]$httpResp.StatusCode
            $loc = [string]$httpResp.Headers["Location"]
            $httpResp.Close()
            return [pscustomobject]@{
                ok         = $true
                statusCode = $code
                location   = $loc
                body       = $body
                error      = ""
            }
        }
        return [pscustomobject]@{
            ok         = $false
            statusCode = 0
            location   = ""
            body       = ""
            error      = $wex.Message
        }
    } catch {
        return [pscustomobject]@{
            ok         = $false
            statusCode = 0
            location   = ""
            body       = ""
            error      = $_.Exception.Message
        }
    } finally {
        if ($resp) { $resp.Close() }
    }
}

function Test-InternetConnectivity {
    # Probe 1: Google 204
    $p1 = Invoke-HttpRawGet -Url "http://connectivitycheck.gstatic.com/generate_204" -TimeoutMs 5000
    if ($p1.ok) {
        if ($p1.statusCode -eq 204) {
            return [pscustomobject]@{ status = "ONLINE"; detail = "gstatic 204 OK" }
        }
        if ($p1.statusCode -in @(301, 302, 303, 307, 308) -or ($p1.statusCode -eq 200 -and $p1.body.Length -gt 0)) {
            return [pscustomobject]@{ status = "CAPTIVE_PORTAL"; detail = "gstatic intercepted (HTTP $($p1.statusCode) $($p1.location))" }
        }
    }

    # Probe 2: Microsoft NCSI exact body check
    $p2 = Invoke-HttpRawGet -Url "http://www.msftconnecttest.com/connecttest.txt" -TimeoutMs 5000
    if ($p2.ok) {
        if ($p2.statusCode -eq 200 -and $p2.body.Trim() -eq "Microsoft Connect Test") {
            return [pscustomobject]@{ status = "ONLINE"; detail = "msftconnecttest OK" }
        }
        if ($p2.statusCode -in @(301, 302, 303, 307, 308) -or ($p2.statusCode -eq 200 -and $p2.body.Trim() -ne "Microsoft Connect Test")) {
            return [pscustomobject]@{ status = "CAPTIVE_PORTAL"; detail = "msftconnecttest intercepted (HTTP $($p2.statusCode) $($p2.location))" }
        }
    }

    $err = if ($p1.error) { $p1.error } else { $p2.error }
    return [pscustomobject]@{ status = "OFFLINE"; detail = "Both probes unreachable ($err)" }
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

function Get-DpapiCredentials {
    if (-not (Test-Path $CredsPath)) { return $null }
    try {
        $cred = Import-Clixml -Path $CredsPath
        if ($cred -and $cred.UserName -and $cred.Password) {
            return $cred
        }
    } catch {
        Write-WatchdogLog "WARN" "Could not decrypt creds.xml (different Windows user?): $($_.Exception.Message)"
    }
    return $null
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
        $reqStream = $req.GetRequestStream()
        $reqStream.Write($bytes, 0, $bytes.Length)
        $reqStream.Close()

        $resp = $req.GetResponse()
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $xml = $sr.ReadToEnd()
        $sr.Close()
        $resp.Close()

        $status = (Extract-XmlTagValue -XmlText $xml -TagName "status").Trim().ToUpper()
        $msg = (Extract-XmlTagValue -XmlText $xml -TagName "message").Trim()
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

function Classify-AuthMessage {
    param([string]$Message)
    if ([string]::IsNullOrWhiteSpace($Message)) { return "transient" }
    if ($Message -match $TransientAuthRegex) { return "transient" }
    if ($Message -match $PermanentAuthRegex) { return "permanent" }
    return "transient"
}

function Open-EdgePortalFallback {
    param([string]$BaseUrl, [hashtable]$State)
    $now = [DateTimeOffset]::UtcNow
    if ($State.lastEdgeOpenUtc) {
        try {
            $prev = [DateTimeOffset]::Parse($State.lastEdgeOpenUtc)
            if (($now - $prev).TotalMinutes -lt 5) { return }
        } catch {}
    }
    $edgePath = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    if (-not (Test-Path $edgePath)) { $edgePath = "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe" }
    if (Test-Path $edgePath) {
        Start-Process -FilePath $edgePath -ArgumentList "$BaseUrl/httpclient.html" | Out-Null
        $State.lastEdgeOpenUtc = $now.ToString("o")
        Write-WatchdogLog "INFO" "Opened Microsoft Edge to $BaseUrl/httpclient.html for fallback portal login."
    }
}

# --- Status Mode ---
$cfg = Load-EffectiveConfig
$state = Load-State

if ($Mode -eq "Status") {
    $wlan = Get-WlanStatus -Iface $cfg.interfaceName
    $ipInfo = Get-IpAndGateway -Iface $cfg.interfaceName
    $credsExist = Test-Path $CredsPath
    $task = Get-ScheduledTask -TaskName "RVCE_AlwaysOn_Watchdog" -ErrorAction SilentlyContinue
    [pscustomobject]@{
        WatchdogTaskInstalled   = [bool]$task
        WatchdogTaskState       = if ($task) { [string]$task.State } else { "Not Installed" }
        DpapiCredsSaved         = $credsExist
        TargetSsid              = $cfg.ssid
        CurrentWlanState        = $wlan.state
        CurrentSsid             = $wlan.ssid
        CurrentSignal           = $wlan.signal
        CurrentBand             = $wlan.band
        CurrentIp               = $ipInfo.ip
        DefaultGateway          = $ipInfo.gateway
        PreferSsidOnlyIfVisible = $cfg.preferSsidOnlyIfVisible
        LastRunUtc              = $state.lastRunUtc
        LastStatus              = $state.lastStatus
        LastDetail              = $state.lastDetail
        LastAck                 = $state.lastAck
        InternetProbe           = $state.internetProbe
        AuthLockedOut           = $state.authLockedOut
        ConsecutiveL1Failures   = $state.consecutiveL1Failures
        ConsecutiveAuthFailures = $state.consecutiveAuthFailures
        ReconnectCount          = $state.reconnectCount
        LogPath                 = $LogPath
    } | Format-List
    exit 0
}

# --- Single-instance mutex (prevents overlapping scheduler ticks) ---
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($false, "Local\RVCE_AlwaysOn_Watchdog_Mutex", [ref]$createdNew)
$hasHandle = $false
try {
    try {
        $hasHandle = $mutex.WaitOne(0, $false)
    } catch [System.Threading.AbandonedMutexException] {
        $hasHandle = $true
    }
    if (-not $hasHandle) {
        exit 0
    }

    $nowUtc = [DateTimeOffset]::UtcNow
    $state.lastRunUtc = $nowUtc.ToString("o")

    # --- STEP 1: Layer 1 Wi-Fi check ---
    $wlan = Get-WlanStatus -Iface $cfg.interfaceName
    $state.lastSsid = $wlan.ssid
    $state.lastSignal = $wlan.signal

    $needWifiConnect = $false
    if ($wlan.state -ne "connected") {
        $needWifiConnect = $true
        Write-WatchdogLog "WARN" "Layer 1 disconnected (state=$($wlan.state))."
    } elseif ($wlan.ssid -ne $cfg.ssid) {
        if ($cfg.preferSsidOnlyIfVisible -and (Test-SsidVisible -TargetSsid $cfg.ssid)) {
            $needWifiConnect = $true
            Write-WatchdogLog "WARN" "Connected to '$($wlan.ssid)' while '$($cfg.ssid)' is visible; switching back."
        } else {
            # User is likely away from campus or PreferSsidOnlyIfVisible is off -> do nothing disruptive
            $probe = Test-InternetConnectivity
            $state.internetProbe = "$($probe.status): $($probe.detail)"
            $state.lastStatus = "OTHER_SSID"
            $state.lastDetail = "On '$($wlan.ssid)'; leaving untouched ($($probe.status))."
            if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
            Write-WatchdogLog "INFO" $state.lastDetail
            exit 0
        }
    }

    if ($needWifiConnect) {
        if ($Mode -in @("DryRun", "TestProbe")) {
            Write-WatchdogLog "INFO" "[$Mode] Would run: netsh wlan connect name=`"$($cfg.ssid)`" interface=`"$($cfg.interfaceName)`""
        } else {
            & netsh wlan connect name="$($cfg.ssid)" interface="$($cfg.interfaceName)" | Out-Null
            $reconnected = $false
            for ($i = 0; $i -lt 6; $i++) {
                Start-Sleep -Seconds 2
                $wlan = Get-WlanStatus -Iface $cfg.interfaceName
                if ($wlan.state -eq "connected" -and $wlan.ssid -eq $cfg.ssid) {
                    $reconnected = $true
                    break
                }
            }
            if ($reconnected) {
                $state.consecutiveL1Failures = 0
                $state.lastSsid = $wlan.ssid
                $state.lastSignal = $wlan.signal
                Write-WatchdogLog "INFO" "Layer 1 reconnected to '$($cfg.ssid)' (signal=$($wlan.signal), band=$($wlan.band))."
            } else {
                $state.consecutiveL1Failures = [int]$state.consecutiveL1Failures + 1
                $state.lastStatus = "L1_FAILED"
                $state.lastDetail = "Failed to connect to '$($cfg.ssid)' (attempt #$($state.consecutiveL1Failures))."
                Write-WatchdogLog "WARN" $state.lastDetail
                if ($cfg.allowAdapterBounce -and $state.consecutiveL1Failures -ge 3 -and (Test-IsAdmin)) {
                    Write-WatchdogLog "WARN" "AllowAdapterBounce enabled & admin: restarting adapter '$($cfg.interfaceName)'."
                    Restart-NetAdapter -Name $cfg.interfaceName -Confirm:$false
                    Start-Sleep -Seconds 6
                    & netsh wlan connect name="$($cfg.ssid)" interface="$($cfg.interfaceName)" | Out-Null
                }
                Write-AtomicJson -Path $StatePath -Object $state
                exit 0
            }
        }
    } else {
        $state.consecutiveL1Failures = 0
    }

    # --- STEP 2: DHCP / Gateway check ---
    $ipInfo = Get-IpAndGateway -Iface $cfg.interfaceName
    $state.lastIp = $ipInfo.ip
    if ($wlan.state -eq "connected" -and ($ipInfo.ip -eq "" -or $ipInfo.ip -like "169.254.*" -or $ipInfo.gateway -eq "")) {
        Write-WatchdogLog "WARN" "Invalid IP/Gateway ($($ipInfo.ip) / $($ipInfo.gateway))."
        $canRenew = $true
        if ($state.lastDhcpRenewUtc) {
            try {
                if (($nowUtc - [DateTimeOffset]::Parse($state.lastDhcpRenewUtc)).TotalMinutes -lt 10) {
                    $canRenew = $false
                }
            } catch {}
        }
        if ($canRenew -and $Mode -eq "RunOnce") {
            & ipconfig /renew "$($cfg.interfaceName)" | Out-Null
            $state.lastDhcpRenewUtc = $nowUtc.ToString("o")
            $ipInfo = Get-IpAndGateway -Iface $cfg.interfaceName
            $state.lastIp = $ipInfo.ip
            Write-WatchdogLog "INFO" "DHCP renew completed (ip=$($ipInfo.ip), gw=$($ipInfo.gateway))."
        }
    }

    # --- STEP 3: Real internet probe (exact HTTP 204 + MSFT Connect Test body) ---
    $probe = Test-InternetConnectivity
    $state.internetProbe = "$($probe.status): $($probe.detail)"

    # --- STEP 4: Sophos /live check ---
    $cred = Get-DpapiCredentials
    $liveAck = ""
    if ($cred) {
        $liveRes = Invoke-SophosLive -BaseUrl $cfg.portalBaseUrl -Username $cred.UserName
        $liveAck = $liveRes.ack
        $state.lastAck = $liveAck
    } else {
        # Safe read-only live probe without user identity
        $liveRes = Invoke-SophosLive -BaseUrl $cfg.portalBaseUrl -Username "__probe_check__"
        $liveAck = $liveRes.ack
        $state.lastAck = "$liveAck (no-creds)"
    }

    if ($Mode -eq "TestProbe") {
        Write-WatchdogLog "INFO" "TESTPROBE | WLAN=$($wlan.state) SSID=$($wlan.ssid) Signal=$($wlan.signal) IP=$($ipInfo.ip) GW=$($ipInfo.gateway) | Internet=$($probe.status) ($($probe.detail)) | SophosLiveAck=$liveAck | DpapiCreds=$([bool]$cred)"
        exit 0
    }

    $needsPortalLogin = (
        $probe.status -eq "CAPTIVE_PORTAL" -or
        ($cred -and ($liveAck -eq "nack" -or $liveAck -eq "login_again"))
    )

    if (-not $needsPortalLogin -and $probe.status -eq "ONLINE") {
        $state.consecutiveAuthFailures = 0
        $state.nextRetryAfterUtc = ""
        $state.lastStatus = "HEALTHY"
        $state.lastDetail = "WLAN OK ($($wlan.signal)) | $($probe.detail) | Sophos=$liveAck"
        if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
        Write-WatchdogLog "INFO" $state.lastDetail
        exit 0
    }

    if (-not $needsPortalLogin -and $probe.status -eq "OFFLINE") {
        $state.lastStatus = "OFFLINE"
        $state.lastDetail = "WLAN connected ($($wlan.ssid)) but probes unreachable: $($probe.detail)"
        if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
        Write-WatchdogLog "WARN" $state.lastDetail
        exit 0
    }

    # --- STEP 5: Layer 2 Sophos Re-Authentication ---
    if (-not $cred) {
        $state.lastStatus = "NEEDS_LOGIN_NO_CREDS"
        $state.lastDetail = "Captive portal detected ($($probe.detail)) and no DPAPI creds.xml saved."
        Write-WatchdogLog "WARN" $state.lastDetail
        if ($Mode -eq "RunOnce" -and $cfg.openEdgeFallback) {
            Open-EdgePortalFallback -BaseUrl $cfg.portalBaseUrl -State $state
        }
        if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
        exit 0
    }

    if ($state.authLockedOut) {
        $state.lastStatus = "AUTH_LOCKED_OUT"
        $state.lastDetail = "Auto-login paused after invalid credentials. Re-run setup_rvce_watchdog.ps1."
        if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
        Write-WatchdogLog "ERROR" $state.lastDetail
        exit 0
    }

    if ($state.nextRetryAfterUtc) {
        try {
            $retryAt = [DateTimeOffset]::Parse($state.nextRetryAfterUtc)
            if ($nowUtc -lt $retryAt) {
                $waitLeft = [Math]::Ceiling(($retryAt - $nowUtc).TotalSeconds)
                $state.lastStatus = "BACKOFF_WAIT"
                $state.lastDetail = "Waiting ${waitLeft}s before next Sophos login retry."
                if ($Mode -eq "RunOnce") { Write-AtomicJson -Path $StatePath -Object $state }
                Write-WatchdogLog "INFO" $state.lastDetail
                exit 0
            }
        } catch {}
    }

    if ($Mode -eq "DryRun") {
        Write-WatchdogLog "INFO" "[DryRun] Would POST $($cfg.portalBaseUrl)/login.xml (mode=191) because probe=$($probe.status), ack=$liveAck"
        exit 0
    }

    Write-WatchdogLog "INFO" "Re-authenticating with Sophos ($($cfg.portalBaseUrl)/login.xml) [probe=$($probe.status), ack=$liveAck]..."
    $loginRes = Invoke-SophosLogin -BaseUrl $cfg.portalBaseUrl -Cred $cred

    if ($loginRes.status -eq "LIVE") {
        Start-Sleep -Seconds 1
        $verify = Test-InternetConnectivity
        $state.internetProbe = "$($verify.status): $($verify.detail)"
        $state.consecutiveAuthFailures = 0
        $state.nextRetryAfterUtc = ""
        $state.reconnectCount = [int]$state.reconnectCount + 1
        $state.lastStatus = "RECONNECTED"
        $state.lastDetail = "Sophos login LIVE ($($loginRes.message)) | Verify=$($verify.status)"
        Write-AtomicJson -Path $StatePath -Object $state
        Write-WatchdogLog "INFO" $state.lastDetail
        exit 0
    }

    if ($loginRes.status -eq "CHALLENGE") {
        $state.lastStatus = "CHALLENGE"
        $state.lastDetail = "Sophos requested interactive challenge: $($loginRes.message)"
        $state.nextRetryAfterUtc = $nowUtc.AddSeconds(120).ToString("o")
        if ($cfg.openEdgeFallback) { Open-EdgePortalFallback -BaseUrl $cfg.portalBaseUrl -State $state }
        Write-AtomicJson -Path $StatePath -Object $state
        Write-WatchdogLog "WARN" $state.lastDetail
        exit 0
    }

    $errKind = Classify-AuthMessage -Message $loginRes.message
    if ($errKind -eq "permanent") {
        $state.authLockedOut = $true
        $state.consecutiveAuthFailures = 0
        $state.nextRetryAfterUtc = ""
        $state.lastStatus = "AUTH_LOCKED_OUT"
        $state.lastDetail = "Permanent auth rejection: $($loginRes.message). Disarmed to protect account."
        Write-AtomicJson -Path $StatePath -Object $state
        Write-WatchdogLog "ERROR" $state.lastDetail
        exit 0
    }

    $fails = [int]$state.consecutiveAuthFailures + 1
    $idx = [Math]::Min($fails - 1, $BackoffSeconds.Count - 1)
    $delaySec = $BackoffSeconds[$idx]
    $state.consecutiveAuthFailures = $fails
    $state.nextRetryAfterUtc = $nowUtc.AddSeconds($delaySec).ToString("o")
    $state.lastStatus = "RETRY_SCHEDULED"
    $state.lastDetail = "Transient login failure #$fails ($($loginRes.message)). Next retry in ${delaySec}s."
    Write-AtomicJson -Path $StatePath -Object $state
    Write-WatchdogLog "WARN" $state.lastDetail
} finally {
    if ($hasHandle) {
        try { $mutex.ReleaseMutex() } catch {}
    }
    $mutex.Dispose()
}
