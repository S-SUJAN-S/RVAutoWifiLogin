/**
 * RVCE WiFi Auto-Login State Machine Engine (v2.5.0)
 *
 * Multi-Gateway Reactive Engine:
 * - Official RVCE Sophos Portal (rvce-fw.rvce.edu.in:8090 / 172.16.0.4:8090, httpclient.html)
 * - Fortinet FortiGate Captive Portal (172.16.0.2:1003, /keepalive, /fgtauth)
 * - Generic Captive Portals
 *
 * States:
 * 1. COLD_START_LOGIN : First connect / laptop boot (when persistentMode is off). Waits for 1 click.
 * 2. SESSION_ACTIVE   : On active session (/keepalive or httpclient.html logged in). Verifies /live ack & updates lastKeepalive.
 * 3. AUTO_RECONNECT   : On login page while armed (or persistentMode on). Auto-fills and retries with backoff.
 * 4. LOGOUT_RECOVERY  : On "successfully log out" page. Runs a true multi-endpoint watchdog loop until restored.
 *
 * Created by Mr. Shashanka Jois, CSE student at RVCE(batch 2027). email: shasedujois@gmail.com LinkedIn: https://www.linkedin.com/in/shashanka-jois-chessmate/
 */

(function () {
  "use strict";

  console.log("[RVCE Auto-Login Engine v2.5.0] Initializing on:", window.location.href);

  const DEFAULT_REFRESH_MINUTES = 3; // Matches live Sophos liveReqTimeInJS = 180s
  const SESSION_ARM_TTL_MS = 12 * 3600 * 1000;
  const CONNECT_BACKOFF_SECONDS = [10, 20, 40, 60];
  const TRANSIENT_BACKOFF_SECONDS = [30, 60, 120];
  const LOGOUT_RETRY_SECONDS = [3, 5, 10];
  const RECOVERY_ENDPOINTS = [
    "http://1.1.1.1",
    "http://connectivitycheck.gstatic.com/generate_204",
    "http://1.0.0.1",
    "http://www.msftconnecttest.com/redirect"
  ];

  const PERMANENT_AUTH_ERROR_RE = /invalid\s+(user\s*name|user|pass\s*word|pass|cred)|incorrect\s+(user\s*name|user|pass\s*word|pass|cred)|wrong\s+(user\s*name|user|pass\s*word|pass|cred)|bad\s+password|authentication\s+failed|login\s+failed|account\s+(is\s+|has\s+been\s+|was\s+)?(disabled|locked|expired|suspended)|not\s+registered|access\s+denied/i;
  const TRANSIENT_AUTH_ERROR_RE = /maximum\s+login\s+limit|limit\s+reached|already\s+logged\s+in|too\s+many\s+(sessions|requests|attempts|logins)|try\s+again|server\s+(busy|error|unavailable)|timed?\s*out|temporary|please\s+wait|network\s+error/i;

  function ensureBridgeLoaded() {
    if (
      document.getElementById("rvce-page-bridge") ||
      (document.documentElement && document.documentElement.dataset.rvceBridgeReady === "1")
    ) {
      return;
    }
    try {
      const script = document.createElement("script");
      script.id = "rvce-page-bridge";
      script.src = chrome.runtime.getURL("page-bridge.js");
      (document.head || document.documentElement).appendChild(script);
      console.log("[RVCE Auto-Login] Page bridge script attached.");
    } catch (e) {
      console.log("[RVCE Auto-Login] Bridge injection notice:", e);
    }
  }

  ensureBridgeLoaded();

  // --- Helper Selectors & Utilities ---
  function extractXmlTag(xmlText, tagName) {
    if (!xmlText || typeof xmlText !== "string") return "";
    const re = new RegExp(
      `<${tagName}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</${tagName}>`,
      "i"
    );
    const match = xmlText.match(re);
    if (!match) return "";
    return (match[1] !== undefined ? match[1] : match[2] || "").trim();
  }

  function isVisible(el) {
    if (!el) return false;
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) &&
      window.getComputedStyle(el).display !== "none" &&
      window.getComputedStyle(el).visibility !== "hidden";
  }

  function isSophosContext() {
    return window.location.href.includes("httpclient.html") || Boolean(document.getElementById("loginbutton"));
  }

  function notifyToolbar(state) {
    try {
      if (chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ action: "setToolbarState", state }, () => {
          void chrome.runtime.lastError;
        });
      }
    } catch (e) {}
  }

  function findUsernameField() {
    const selectors = [
      "#username",
      "input[name='username']",
      "input[name='user']",
      "input[name='auth_user']",
      "input[id*='username' i]",
      "input[id*='user' i]",
      "input[placeholder*='username' i]",
      "input[placeholder*='user' i]",
      "input[type='text']",
      "input[type='email']"
    ];
    for (const sel of selectors) {
      const elements = Array.from(document.querySelectorAll(sel));
      const visible = elements.find(isVisible);
      if (visible) return visible;
    }
    return document.querySelector(selectors.join(", "));
  }

  function findPasswordField() {
    const selectors = [
      "#password",
      "input[name='password']",
      "input[name='pass']",
      "input[name='auth_pass']",
      "input[id*='password' i]",
      "input[id*='pass' i]",
      "input[placeholder*='password' i]",
      "input[type='password']"
    ];
    for (const sel of selectors) {
      const elements = Array.from(document.querySelectorAll(sel));
      const visible = elements.find(isVisible);
      if (visible) return visible;
    }
    return document.querySelector(selectors.join(", "));
  }

  function findLoginButton() {
    const dedicatedSelectors = [
      "#loginbutton",
      "a[href*='submitRequest']",
      "#loginbtn",
      "#loginBtn",
      "#login-btn",
      "#btnLogin",
      "#btn-login",
      "#submitButton",
      "#submitbtn",
      "#submitBtn",
      "#btnSubmit",
      "#signInBtn",
      "#btnSignIn",
      "button#submit",
      "input#submit"
    ];

    for (const sel of dedicatedSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const text = (el.innerText || el.textContent || el.value || "").trim().toLowerCase();
        if (!/sign[\s-]?out|log[\s-]?out|disconnect/i.test(text)) {
          return el;
        }
      }
    }

    const broadQuery = "button, input[type='submit'], input[type='button'], a.button, a.btn, div.button, div.btn, span.button, span.btn, [role='button'], a[href*='submitRequest'], a[href*='login'], a[href^='javascript:']";
    const candidates = Array.from(document.querySelectorAll(broadQuery));

    const matchedCandidate = candidates.find((el) => {
      const text = (
        el.innerText ||
        el.textContent ||
        el.value ||
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        ""
      ).trim().toLowerCase();

      if (/sign[\s-]?out|log[\s-]?out|disconnect|cancel/i.test(text)) {
        return false;
      }

      if (/sign[\s-]?in|sign-in|log[\s-]?in|log-in|submit|continue|connect|authenticate|credential login|proceed|access internet/i.test(text)) {
        return true;
      }

      const onclickAttr = el.getAttribute("onclick") || "";
      const hrefAttr = el.getAttribute("href") || "";
      if (/submitRequest|validateLogin|doLogin|login|auth/i.test(onclickAttr + hrefAttr)) {
        return true;
      }

      return false;
    });

    if (matchedCandidate) return matchedCandidate;

    const userField = findUsernameField();
    const form = userField ? userField.closest("form") : null;
    if (form) {
      const formSubmit = form.querySelector("button[type='submit'], input[type='submit'], button, input[type='button']");
      if (formSubmit) {
        const text = (formSubmit.innerText || formSubmit.value || "").trim().toLowerCase();
        if (!/sign[\s-]?out|log[\s-]?out/i.test(text)) {
          return formSubmit;
        }
      }
    }

    const genericSubmit = document.querySelector("button[type='submit'], input[type='submit']");
    if (genericSubmit) {
      const text = (genericSubmit.innerText || genericSubmit.value || "").trim().toLowerCase();
      if (!/sign[\s-]?out|log[\s-]?out/i.test(text)) {
        return genericSubmit;
      }
    }

    return null;
  }

  function triggerUniversalSubmit(loginButton) {
    console.log("[RVCE Auto-Login] Dispatching universal submit...");

    const bridgeReady = Boolean(
      document.documentElement && document.documentElement.dataset.rvceBridgeReady === "1"
    );

    window.dispatchEvent(new CustomEvent("RVCE_TRIGGER_LOGIN"));

    if (!bridgeReady) {
      try {
        if (chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({ action: "executeInMainWorld" }, (res) => {
            void chrome.runtime.lastError;
            console.log("[RVCE Auto-Login] Background main world execution ACK:", res);
          });
        }
      } catch (e) {}
    }

    if (loginButton) {
      const parentLink = loginButton.closest("a");
      const isJavascriptLink = (
        (loginButton.tagName === "A" && (loginButton.getAttribute("href") || "").toLowerCase().startsWith("javascript:")) ||
        (parentLink && (parentLink.getAttribute("href") || "").toLowerCase().startsWith("javascript:"))
      );

      if (!isJavascriptLink) {
        try {
          loginButton.focus();
          loginButton.click();
        } catch (e) {}
      }
    }

    const userField = findUsernameField();
    const form = (loginButton ? loginButton.closest("form") : null) || (userField ? userField.closest("form") : null);
    if (form) {
      try {
        form.requestSubmit();
      } catch (e) {
        try {
          form.submit();
        } catch (err) {}
      }
    }
  }

  function setInputValue(element, value) {
    if (!element) return;
    element.focus();
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  }

  // --- Page Classification ---
  function isLogoutPage() {
    const text = document.body ? document.body.innerText.toLowerCase() : "";
    const url = window.location.href.toLowerCase();

    if (isKeepalivePage()) return false;

    return (
      url.includes("/logout") ||
      text.includes("successfully log out") ||
      text.includes("successfully logged out") ||
      text.includes("you have logged out") ||
      text.includes("you have been logged out") ||
      text.includes("session terminated")
    );
  }

  function isKeepalivePage() {
    const url = window.location.href.toLowerCase();
    const text = document.body ? document.body.innerText.toLowerCase() : "";

    const credsEl = document.getElementById("credentials");
    const loggedinMsgEl = document.getElementById("loggedin-message");
    const loggedinViewEl = document.getElementById("loggedin-view");
    const loginBtnEl = document.getElementById("loginbutton");
    const loginBtnText = loginBtnEl ? (loginBtnEl.innerText || "").trim().toLowerCase() : "";

    const isSophosActive = (
      text.includes("you are signed in as") ||
      text.includes("you are signed in") ||
      text.includes("do not close this page") ||
      text.includes("if you do, you will be signed out") ||
      (credsEl && credsEl.classList.contains("loggedin")) ||
      (loggedinMsgEl && loggedinMsgEl.classList.contains("loggedin")) ||
      (loggedinViewEl && isVisible(loggedinViewEl)) ||
      loginBtnText === "sign out"
    );

    if (isSophosActive) return true;

    return (
      url.includes("/keepalive") ||
      text.includes("secure operations center") ||
      text.includes("session monitor") ||
      text.includes("authentication refresh cycle") ||
      text.includes("session active")
    );
  }

  function isLoginPage() {
    if (isKeepalivePage()) return false;
    if (isLogoutPage()) return false;

    const userField = findUsernameField();
    const passField = findPasswordField();
    if (!userField || !passField) return false;

    const credsContainer = document.getElementById("credentials");
    if (credsContainer && credsContainer.classList.contains("loggedin")) {
      return false;
    }

    const text = document.body ? document.body.innerText.toLowerCase() : "";
    if (text.includes("you are signed in") || text.includes("do not close this page")) {
      return false;
    }

    return true;
  }

  function getAuthErrorInfo() {
    const statusEl = document.getElementById("statusmessage");
    const statusText = statusEl ? (statusEl.innerText || "").trim() : "";
    const statusLower = statusText.toLowerCase();
    const bodyText = document.body ? document.body.innerText : "";
    const statusIsRedWithError = Boolean(statusEl && statusEl.className.includes("red") && statusText.length > 0);

    const combined = `${statusText} ${bodyText}`;

    const hasSignal =
      statusIsRedWithError ||
      statusLower.includes("fail") ||
      statusLower.includes("invalid") ||
      statusLower.includes("limit reached") ||
      statusLower.includes("incorrect") ||
      PERMANENT_AUTH_ERROR_RE.test(statusText) ||
      TRANSIENT_AUTH_ERROR_RE.test(statusText) ||
      /invalid username or password|authentication failed|login failed|bad password|maximum login limit/i.test(bodyText);

    if (!hasSignal) return null;

    if (TRANSIENT_AUTH_ERROR_RE.test(statusText) || TRANSIENT_AUTH_ERROR_RE.test(combined)) {
      return { kind: "transient", text: statusText || "Transient portal error / login limit" };
    }
    if (PERMANENT_AUTH_ERROR_RE.test(statusText) || PERMANENT_AUTH_ERROR_RE.test(combined)) {
      return { kind: "permanent", text: statusText || "Invalid username or password" };
    }
    return { kind: "transient", text: statusText || "Portal rejected login temporarily" };
  }

  // --- UI Components ---
  function injectTopBanner(text, backgroundColor = "#28a745", cursor = "pointer") {
    let banner = document.getElementById("rvce-auto-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "rvce-auto-banner";
      document.body.prepend(banner);
    }

    banner.textContent = text;
    Object.assign(banner.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "100%",
      backgroundColor: backgroundColor,
      color: "#ffffff",
      textAlign: "center",
      padding: "12px 16px",
      boxSizing: "border-box",
      fontSize: "15px",
      fontWeight: "bold",
      fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      cursor: cursor,
      zIndex: "999999",
      boxShadow: "0 2px 8px rgba(0,0,0,0.3)",
      letterSpacing: "0.3px",
      userSelect: "none",
      transition: "background-color 0.2s ease"
    });

    return banner;
  }

  function removeTopBanner() {
    const banner = document.getElementById("rvce-auto-banner");
    if (banner) banner.remove();
  }

  function injectKeepaliveBadge(remainingSeconds, onManualRefresh, gatewayName = "", statusNote = "") {
    let badge = document.getElementById("rvce-keepalive-badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "rvce-keepalive-badge";
      Object.assign(badge.style, {
        position: "fixed",
        top: "16px",
        right: "16px",
        backgroundColor: "#16a34a",
        color: "#ffffff",
        padding: "8px 16px",
        borderRadius: "24px",
        fontSize: "13px",
        fontWeight: "600",
        fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        zIndex: "999999",
        boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        gap: "10px",
        userSelect: "none"
      });

      const textSpan = document.createElement("span");
      textSpan.id = "rvce-badge-text";
      badge.appendChild(textSpan);

      const refreshBtn = document.createElement("button");
      refreshBtn.id = "rvce-badge-refresh";
      refreshBtn.textContent = "↻ Refresh";
      Object.assign(refreshBtn.style, {
        background: "rgba(255,255,255,0.25)",
        color: "#ffffff",
        border: "none",
        borderRadius: "12px",
        padding: "3px 8px",
        fontSize: "11px",
        fontWeight: "bold",
        cursor: "pointer",
        transition: "background 0.2s"
      });
      refreshBtn.addEventListener("mouseenter", () => {
        refreshBtn.style.background = "rgba(255,255,255,0.4)";
      });
      refreshBtn.addEventListener("mouseleave", () => {
        refreshBtn.style.background = "rgba(255,255,255,0.25)";
      });
      refreshBtn.addEventListener("click", onManualRefresh);
      badge.appendChild(refreshBtn);

      document.body.appendChild(badge);
    }

    const textSpan = document.getElementById("rvce-badge-text");
    if (textSpan) {
      const minutes = Math.floor(Math.max(0, remainingSeconds) / 60);
      const seconds = Math.max(0, remainingSeconds) % 60;
      const formatted = `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
      const gwLabel = gatewayName ? ` [${gatewayName}]` : "";
      const note = statusNote ? ` • ${statusNote}` : "";
      textSpan.textContent = `RVCE Keepalive Active${gwLabel}${note} • Refresh in ${formatted}`;
    }
  }

  function removeKeepaliveBadge() {
    const badge = document.getElementById("rvce-keepalive-badge");
    if (badge) badge.remove();
  }

  // --- Timers & State ---
  let currentState = null; // "LOGIN", "ACTIVE", "LOGOUT"
  let debouncedStateCheck = null;
  let activeCountdownInterval = null;
  let activeConnectingTimeout = null;
  let activeRetryTimer = null;
  let activeLogoutTimer = null;
  let connectAttemptCount = 0;
  let transientRetryCount = 0;
  let lastKeepaliveTriggerMs = 0;
  let activeRefreshFn = null;
  let activeExecuteLoginFn = null;
  let lastKnownAuthErrorKey = "";
  let cachedGatewayLabel = "";
  let cachedRefreshNote = "";
  let cachedIntervalMinutes = DEFAULT_REFRESH_MINUTES;
  let remainingSeconds = DEFAULT_REFRESH_MINUTES * 60;

  function clearAllActionTimers() {
    if (activeCountdownInterval) {
      clearInterval(activeCountdownInterval);
      activeCountdownInterval = null;
    }
    if (activeConnectingTimeout) {
      clearTimeout(activeConnectingTimeout);
      activeConnectingTimeout = null;
    }
    if (activeRetryTimer) {
      clearTimeout(activeRetryTimer);
      activeRetryTimer = null;
    }
    if (activeLogoutTimer) {
      clearTimeout(activeLogoutTimer);
      activeLogoutTimer = null;
    }
  }

  // --- Perform Login Routine ---
  function performLogin(data, onSuccess, onFail) {
    if (!data.username || !data.password) {
      if (onFail) onFail("No credentials configured. Please enter them in the extension popup.");
      return;
    }

    const usernameField = findUsernameField();
    const passwordField = findPasswordField();
    const loginButton = findLoginButton();

    if (usernameField && passwordField) {
      setInputValue(usernameField, data.username);
      setInputValue(passwordField, data.password);
      console.log("[RVCE Auto-Login] Credentials populated.");

      if (onSuccess) onSuccess();

      setTimeout(() => {
        triggerUniversalSubmit(loginButton);
      }, 300);
    } else {
      if (onFail) onFail("Login input fields could not be found.");
    }
  }

  // --- Listen to Verified /live Keepalive Results from Page Bridge ---
  window.addEventListener("RVCE_LIVE_REFRESH_RESULT", (ev) => {
    const detail = (ev && ev.detail) || {};
    const ack = String(detail.ack || "").toLowerCase();
    console.log("[RVCE Auto-Login] Verified /live result:", ack, detail.message || "");

    if (ack === "ack") {
      cachedRefreshNote = "ACK";
      chrome.storage.local.set({
        lastKeepalive: Date.now(),
        consecutiveFailures: 0,
        lastWatchdogStatus: "LIVE",
        lastWatchdogDetail: "Sophos /live acknowledged (ack).",
        lastWatchdogTime: Date.now()
      });
      notifyToolbar("LIVE");
    } else if (ack === "live_off") {
      cachedRefreshNote = "live_off";
      // Update lastKeepalive so active multi-day sessions do not silently disarm after 12h
      chrome.storage.local.set({
        lastKeepalive: Date.now(),
        lastWatchdogStatus: "LIVE",
        lastWatchdogDetail: "Sophos live_off; session tab active.",
        lastWatchdogTime: Date.now()
      });
      notifyToolbar("LIVE");
    } else if (ack === "nack" || ack === "login_again") {
      cachedRefreshNote = "Re-auth...";
      notifyToolbar("RETRYING");
      // Trigger immediate background login or transition once DOM updates
      if (chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ action: "runHealthCheckNow", forceLoginProbe: true }, () => {
          void chrome.runtime.lastError;
        });
      }
    } else {
      cachedRefreshNote = "Retry soon";
      notifyToolbar("RETRYING");
    }

    if (currentState === "ACTIVE" && activeRefreshFn) {
      injectKeepaliveBadge(remainingSeconds, activeRefreshFn, cachedGatewayLabel, cachedRefreshNote);
    }
  });

  // --- Reactive State Machine Handlers ---
  function handleLogoutRecovery() {
    console.log("[RVCE State Machine] Entering State: LOGOUT_RECOVERY");
    clearAllActionTimers();
    removeKeepaliveBadge();
    notifyToolbar("RETRYING");

    let attempts = 0;
    const banner = injectTopBanner("Session logged out. Reconnecting to RVCE WiFi...", "#28a745", "pointer");

    const scheduleNextAttempt = () => {
      const idx = Math.min(attempts - 1, LOGOUT_RETRY_SECONDS.length - 1);
      const waitSec = LOGOUT_RETRY_SECONDS[Math.max(0, idx)];
      if (activeLogoutTimer) clearTimeout(activeLogoutTimer);
      activeLogoutTimer = setTimeout(attemptRecovery, waitSec * 1000);
      banner.textContent = `Reconnecting to RVCE WiFi (Attempt #${attempts}, next retry in ${waitSec}s)... Click to force now`;
    };

    const attemptRecovery = () => {
      if (currentState !== "LOGOUT") return;
      attempts++;
      console.log(`[RVCE State Machine] Recovery attempt #${attempts}. Cancelling hanging requests...`);

      try {
        window.stop();
      } catch (e) {}

      const targetUrl = RECOVERY_ENDPOINTS[(attempts - 1) % RECOVERY_ENDPOINTS.length];
      scheduleNextAttempt();

      setTimeout(() => {
        if (currentState !== "LOGOUT") return;
        try {
          window.location.replace(targetUrl);
        } catch (e) {
          window.location.href = targetUrl;
        }
      }, 100);
    };

    banner.addEventListener("click", () => {
      if (activeLogoutTimer) clearTimeout(activeLogoutTimer);
      attemptRecovery();
    });
    activeLogoutTimer = setTimeout(attemptRecovery, 400);
  }

  function handleSessionActive() {
    console.log("[RVCE State Machine] Entering State: SESSION_ACTIVE");
    clearAllActionTimers();
    removeTopBanner();

    connectAttemptCount = 0;
    transientRetryCount = 0;
    lastKnownAuthErrorKey = "";

    sessionStorage.setItem("rvce_session_armed", "true");
    chrome.storage.local.set({
      sessionArmed: true,
      lastKeepalive: Date.now(),
      consecutiveFailures: 0,
      authLockedOut: false,
      lastWatchdogStatus: "LIVE",
      lastWatchdogTime: Date.now()
    });
    notifyToolbar("LIVE");

    const isSophos = isSophosContext();
    cachedGatewayLabel = isSophos ? "Sophos" : "Fortinet";
    cachedRefreshNote = "";

    chrome.storage.local.get(["refreshInterval", "username"], (result) => {
      const parsed = parseInt(result.refreshInterval, 10);
      cachedIntervalMinutes = (!isNaN(parsed) && parsed >= 1) ? Math.min(30, parsed) : DEFAULT_REFRESH_MINUTES;
      remainingSeconds = cachedIntervalMinutes * 60;
      lastKeepaliveTriggerMs = Date.now();

      const performRefresh = () => {
        console.log("[RVCE Auto-Login] Performing verified keepalive refresh...");
        remainingSeconds = cachedIntervalMinutes * 60;
        lastKeepaliveTriggerMs = Date.now();
        injectKeepaliveBadge(remainingSeconds, performRefresh, cachedGatewayLabel, cachedRefreshNote);

        const bridgeReady = Boolean(
          document.documentElement && document.documentElement.dataset.rvceBridgeReady === "1"
        );
        const userVal = result.username || (document.getElementById("username") || {}).value || "";

        if (isSophos && !bridgeReady) {
          const escapedLower = String(userVal).replace(/'/g, "''").toLowerCase();
          const pingUrl = `/live?mode=192&username=${encodeURIComponent(escapedLower)}&a=${Date.now()}&producttype=0`;
          fetch(pingUrl, { method: "GET", cache: "no-store" })
            .then((res) => res.text())
            .then((xml) => {
              const ack = extractXmlTag(xml, "ack").toLowerCase();
              window.dispatchEvent(new CustomEvent("RVCE_LIVE_REFRESH_RESULT", { detail: { ok: true, ack } }));
            })
            .catch(() => {
              window.dispatchEvent(new CustomEvent("RVCE_LIVE_REFRESH_RESULT", { detail: { ok: false, ack: "error" } }));
            });
        } else {
          window.dispatchEvent(new CustomEvent("RVCE_TRIGGER_REFRESH", { detail: { username: userVal } }));
        }
      };

      activeRefreshFn = performRefresh;
      injectKeepaliveBadge(remainingSeconds, performRefresh, cachedGatewayLabel, cachedRefreshNote);

      activeCountdownInterval = setInterval(() => {
        const elapsedSec = Math.floor((Date.now() - lastKeepaliveTriggerMs) / 1000);
        remainingSeconds = Math.max(0, cachedIntervalMinutes * 60 - elapsedSec);
        if (remainingSeconds <= 0) {
          performRefresh();
        } else {
          injectKeepaliveBadge(remainingSeconds, performRefresh, cachedGatewayLabel, cachedRefreshNote);
        }
      }, 1000);
    });
  }

  function handleAuthErrorOnLogin(errInfo, banner) {
    const errKey = `${errInfo.kind}:${errInfo.text}`;
    if (errKey === lastKnownAuthErrorKey && errInfo.kind === "permanent") return;
    lastKnownAuthErrorKey = errKey;

    if (activeConnectingTimeout) {
      clearTimeout(activeConnectingTimeout);
      activeConnectingTimeout = null;
    }

    if (errInfo.kind === "permanent") {
      if (activeRetryTimer) {
        clearTimeout(activeRetryTimer);
        activeRetryTimer = null;
      }
      console.log("[RVCE State Machine] Permanent auth failure. Disarming auto-login:", errInfo.text);
      sessionStorage.removeItem("rvce_session_armed");
      chrome.storage.local.set({
        sessionArmed: false,
        authLockedOut: true,
        lastWatchdogStatus: "AUTH_ERROR",
        lastWatchdogDetail: errInfo.text,
        lastWatchdogTime: Date.now()
      });
      notifyToolbar("AUTH_ERROR");
      injectTopBanner(`Authentication Failed: ${errInfo.text}. Check credentials in popup.`, "#dc2626", "default");
      return;
    }

    // Transient error (e.g. max login limit right after Wi-Fi roam) -> stay armed and retry with backoff
    transientRetryCount++;
    const idx = Math.min(transientRetryCount - 1, TRANSIENT_BACKOFF_SECONDS.length - 1);
    const delaySec = TRANSIENT_BACKOFF_SECONDS[idx];
    console.log(`[RVCE State Machine] Transient auth error (${errInfo.text}). Retrying #${transientRetryCount} in ${delaySec}s.`);

    chrome.storage.local.set({
      lastWatchdogStatus: "RETRYING",
      lastWatchdogDetail: `${errInfo.text} (retry #${transientRetryCount} in ${delaySec}s)`,
      lastWatchdogTime: Date.now()
    });
    notifyToolbar("RETRYING");

    const targetBanner = banner || injectTopBanner("", "#d97706", "pointer");
    targetBanner.style.backgroundColor = "#d97706";
    targetBanner.style.cursor = "pointer";
    targetBanner.textContent = `${errInfo.text} — Auto-retrying (#${transientRetryCount}) in ${delaySec}s (click to retry now)`;

    if (activeRetryTimer) clearTimeout(activeRetryTimer);
    activeRetryTimer = setTimeout(() => {
      if (currentState === "LOGIN" && activeExecuteLoginFn) {
        lastKnownAuthErrorKey = "";
        activeExecuteLoginFn();
      }
    }, delaySec * 1000);
  }

  function handleLoginPage() {
    console.log("[RVCE State Machine] Entering State: LOGIN_PAGE");
    clearAllActionTimers();
    removeKeepaliveBadge();
    lastKnownAuthErrorKey = "";
    activeExecuteLoginFn = null;

    chrome.storage.local.get(
      ["username", "password", "sessionArmed", "lastKeepalive", "persistentMode", "authLockedOut"],
      (storageData) => {
        const banner = injectTopBanner("Auto-Continue", "#28a745", "pointer");

        const initialErr = getAuthErrorInfo();
        if (initialErr) {
          handleAuthErrorOnLogin(initialErr, banner);
          if (initialErr.kind === "permanent") return;
        }

        if (storageData.authLockedOut === true && !initialErr) {
          injectTopBanner("Auto-login paused after invalid credentials. Update settings in popup.", "#dc2626", "default");
          notifyToolbar("AUTH_ERROR");
          return;
        }

        const sessionArmedLocal = sessionStorage.getItem("rvce_session_armed") === "true";
        const storageArmed =
          storageData.sessionArmed === true &&
          (Date.now() - (storageData.lastKeepalive || 0) < SESSION_ARM_TTL_MS);
        const isArmed = storageData.persistentMode === true || sessionArmedLocal || storageArmed;

        banner.addEventListener("mouseenter", () => {
          if (banner.textContent === "Auto-Continue") banner.style.backgroundColor = "#218838";
        });
        banner.addEventListener("mouseleave", () => {
          if (banner.textContent === "Auto-Continue") banner.style.backgroundColor = "#28a745";
        });

        const executeLogin = () => {
          if (activeRetryTimer) {
            clearTimeout(activeRetryTimer);
            activeRetryTimer = null;
          }
          if (activeConnectingTimeout) {
            clearTimeout(activeConnectingTimeout);
            activeConnectingTimeout = null;
          }

          connectAttemptCount++;
          banner.textContent = connectAttemptCount > 1
            ? `Connecting to RVCE WiFi (Attempt #${connectAttemptCount})...`
            : "Connecting to RVCE WiFi...";
          banner.style.backgroundColor = "#16a34a";
          banner.style.cursor = "pointer";

          sessionStorage.setItem("rvce_session_armed", "true");
          chrome.storage.local.set({ sessionArmed: true, lastKeepalive: Date.now() });
          notifyToolbar("RETRYING");

          activeConnectingTimeout = setTimeout(() => {
            if (!isLoginPage()) return;
            const err = getAuthErrorInfo();
            if (err) {
              handleAuthErrorOnLogin(err, banner);
              return;
            }
            const idx = Math.min(connectAttemptCount - 1, CONNECT_BACKOFF_SECONDS.length - 1);
            const delaySec = CONNECT_BACKOFF_SECONDS[idx];
            console.log(`[RVCE Auto-Login] Still on login page. Scheduling auto-retry in ${delaySec}s.`);
            banner.textContent = `Still connecting... Auto-retrying in ${delaySec}s (click to retry now)`;
            banner.style.backgroundColor = "#d97706";
            activeRetryTimer = setTimeout(() => {
              if (currentState === "LOGIN") executeLogin();
            }, delaySec * 1000);
          }, 8000);

          performLogin(
            storageData,
            () => {},
            (errMessage) => {
              if (activeConnectingTimeout) clearTimeout(activeConnectingTimeout);
              banner.textContent = `${errMessage} (click to retry)`;
              banner.style.backgroundColor = "#d97706";
              sessionStorage.removeItem("rvce_session_armed");
              chrome.storage.local.set({ sessionArmed: false });
            }
          );
        };

        activeExecuteLoginFn = executeLogin;
        banner.addEventListener("click", () => {
          lastKnownAuthErrorKey = "";
          executeLogin();
        });

        if (isArmed && !initialErr) {
          console.log("[RVCE State Machine] State: AUTO_RECONNECT. Auto-pressing in 600ms.");
          activeRetryTimer = setTimeout(executeLogin, 600);
        } else if (!initialErr) {
          console.log("[RVCE State Machine] State: COLD_START_LOGIN. Waiting for single user click.");
        }
      }
    );
  }

  // --- React to updated credentials / clear from popup ---
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.authLockedOut && changes.authLockedOut.newValue === false && currentState === "LOGIN") {
        lastKnownAuthErrorKey = "";
        transientRetryCount = 0;
        currentState = null;
        scheduleStateCheck();
      }
    });
  }

  // --- Clear Session Message Listener (fixes popup.js sessionStorage bug) ---
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message && message.action === "clearSessionState") {
        clearAllActionTimers();
        sessionStorage.removeItem("rvce_session_armed");
        currentState = null;
        connectAttemptCount = 0;
        transientRetryCount = 0;
        lastKnownAuthErrorKey = "";
        removeKeepaliveBadge();
        removeTopBanner();
        console.log("[RVCE State Machine] Cleared session state from popup request.");
      }
    });
  }

  // --- Edge Sleeping Tabs Wake-Up Handler ---
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      runReactiveStateMachine();
      if (
        currentState === "ACTIVE" &&
        activeRefreshFn &&
        Date.now() - lastKeepaliveTriggerMs >= cachedIntervalMinutes * 60 * 1000
      ) {
        activeRefreshFn();
      }
    }
  });

  // --- Live Reactive State Machine Controller ---
  function runReactiveStateMachine() {
    ensureBridgeLoaded();

    if (isKeepalivePage()) {
      if (currentState !== "ACTIVE") {
        currentState = "ACTIVE";
        handleSessionActive();
      }
    } else if (isLogoutPage()) {
      if (currentState !== "LOGOUT") {
        currentState = "LOGOUT";
        handleLogoutRecovery();
      }
    } else if (isLoginPage()) {
      if (currentState !== "LOGIN") {
        currentState = "LOGIN";
        handleLoginPage();
      } else {
        const errInfo = getAuthErrorInfo();
        if (errInfo) {
          handleAuthErrorOnLogin(errInfo, document.getElementById("rvce-auto-banner"));
        }
      }
    }
  }

  function scheduleStateCheck() {
    if (debouncedStateCheck) clearTimeout(debouncedStateCheck);
    debouncedStateCheck = setTimeout(runReactiveStateMachine, 120);
  }

  const domObserver = new MutationObserver(() => {
    scheduleStateCheck();
  });

  function startEngine() {
    runReactiveStateMachine();

    if (document.body) {
      domObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"]
      });
    }

    setInterval(runReactiveStateMachine, 1500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startEngine);
  } else {
    startEngine();
  }
})();
