# RVCE Always-On Windows Guard (Browser-Free Companion)

Optional Windows companion scripts for keeping a laptop connected to **RVCE Wi-Fi (802.1X PEAP)** and **Sophos Captive Portal** across multi-day unattended runs, even when the browser is closed or sleeping tabs.

> **Security:** Zero credentials are stored in this repository. Credentials are entered interactively on the user's own PC and encrypted with **Windows DPAPI** in `%LOCALAPPDATA%\RVCEAlwaysOn\creds.xml` (readable only by that Windows user account).

## Option 1 (Recommended): Single-File `RVCE_AlwaysOn.bat`

Copy `RVCE_AlwaysOn.bat` anywhere (for example, your Desktop) and double-click it:

- **First run only:** Prompts for RVCE Sophos username + hidden password once and saves DPAPI-encrypted `creds.xml`.
- **From any network / after restart:** Automatically switches to `RVCE` when in range, waits for Windows 802.1X boot handshakes, flushes DNS, waits/renews DHCP, probes real internet (`gstatic 204` + exact `Microsoft Connect Test` body), pings Sophos `/live?mode=192` every 120s, and re-authenticates via `login.xml` (`mode=191`) with strict TLS 1.2.
- **While the CMD window is open:** Keeps the PC awake (screen can still turn off) and disables QuickEdit so clicking the window never freezes the loop.
- **Close the window (`X` or `Ctrl+C`):** Instantly restores normal Wi-Fi and sleep (zero Scheduled Tasks, zero permanent Wi-Fi/power changes).

Optional flags: `--selftest`, `--status`, `--reset-creds`.

## Option 2: Background Scheduled Task (No CMD Window)

`powershell
# Interactive setup (DPAPI creds + 2-minute Scheduled Task)
.\setup_rvce_watchdog.ps1

# Check live health
.\rvce_watchdog.ps1 -Mode Status

# Safe read-only probe
.\rvce_watchdog.ps1 -Mode TestProbe

# Uninstall task and delete local DPAPI creds/logs
.\uninstall_rvce_watchdog.ps1 -DeleteData
`

## Recommended Intel AX211 Stability Tweaks (Admin PowerShell)

`powershell
Set-NetAdapterAdvancedProperty -Name "Wi-Fi" -DisplayName "MIMO Power Save Mode" -DisplayValue "No SMPS"
Set-NetAdapterAdvancedProperty -Name "Wi-Fi" -DisplayName "Preferred Band" -DisplayValue "3. Prefer 5GHz band"
`

Keep DNS on **Automatic (DHCP)** because RVCE uses split-horizon DNS (internal `rvce-fw.rvce.edu.in` resolves to `172.16.0.4`).