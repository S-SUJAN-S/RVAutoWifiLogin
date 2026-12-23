# Privacy Policy for RVCE WiFi Auto-Login

**Last Updated**: December 2026  
**Extension Name**: RVCE WiFi Auto-Login  
**Developer**: Shashanka Jois  

## 1. Overview
The **RVCE WiFi Auto-Login** browser extension (for Microsoft Edge and Google Chrome) is an open-source tool built to simplify and automate campus Wi-Fi captive portal authentication for students and faculty at RV College of Engineering (RVCE), Bengaluru.

Your privacy is our top priority. This extension is designed with a **privacy-first, zero-telemetry** architecture.

---

## 2. Information We Handle
The extension handles only the minimum data required to perform its single purpose:

- **Wi-Fi Username**: Entered manually by the user in the popup.
- **Wi-Fi Password**: Entered manually by the user in the popup.
- **Portal Gateway & Keepalive Preferences**: User-selected gateway host, refresh interval (default: 3 minutes), background watchdog toggle, and multi-day auto-reconnect toggle.

---

## 3. How Your Data Is Stored & Used
- **100% Local Storage**: All credentials and settings are stored locally on your device using Chromium's official `chrome.storage.local` API. Note that `chrome.storage.local` stores data locally as **unencrypted** JSON in your browser profile directory, so avoid installing this extension on shared or untrusted computers.
- **No External Telemetry or Backend Servers**: The extension has **no backend servers, no analytics, and no tracking**. When Background Watchdog is enabled and Sophos returns `live_off`, it sends a lightweight header-only connectivity check (`no-cors`) to standard connectivity endpoints (`connectivitycheck.gstatic.com/generate_204` and `www.msftconnecttest.com/connecttest.txt`) with zero personal data.
- **Scoped Credential Usage**: Credentials are sent **only** over HTTPS to the configured RVCE campus captive portal (`rvce-fw.rvce.edu.in:8090`, `172.16.0.4:8090`, `172.16.0.2:1003`, or a custom gateway explicitly approved by the user).

---

## 4. Third-Party Sharing
We do **NOT** sell, rent, trade, share, or transmit your personal data or credentials to any third party under any circumstances.

---

## 5. Data Retention & Deletion
- Your credentials remain stored locally on your machine for as long as you use the extension.
- You can delete your saved credentials at any time by:
  1. Clicking the extension icon in the toolbar.
  2. Clicking the **"Clear Saved Credentials"** button (which also clears open portal tab session state).
  3. Or uninstalling the extension from `edge://extensions` or `chrome://extensions`.

---

## 6. Open Source Transparency
The full source code of this extension is publicly accessible on GitHub for auditing, inspection, and verification by any student, faculty member, or security researcher.

---

## 7. Contact
If you have any questions, feedback, or concerns regarding this privacy policy:
- Open an issue on GitHub: [RVAutoWifiLogin Repository](https://github.com/Shash-J/RVAutoWifiLogin)
