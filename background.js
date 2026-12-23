// RVCE WiFi Auto-Login Service Worker (v2.5.0)
// Created by Mr. Shashanka Jois, CSE student at RVCE(batch 2027). email: shasedujois@gmail.com LinkedIn: https://www.linkedin.com/in/shashanka-jois-chessmate/

const DEFAULT_PORTAL_IP = "rvce-fw.rvce.edu.in:8090"; // Official RVCE Sophos Portal (liveReqTimeInJS = 180s)
const DEFAULT_REFRESH_MINUTES = 3;
const BUILTIN_HOSTNAMES = ["rvce-fw.rvce.edu.in", "172.16.0.4", "172.16.0.2"];
const SCRIPT_ID = "rvce-dynamic-portal-script";
const BRIDGE_SCRIPT_ID = "rvce-dynamic-bridge-script";
const WATCHDOG_ALARM = "rvce-watchdog-alarm";
const RETRY_ALARM = "rvce-watchdog-retry";
const SESSION_ARM_TTL_MS = 12 * 3600 * 1000;
const FETCH_TIMEOUT_MS = 6000;
const TRANSIENT_BACKOFF_SECONDS = [15, 30, 60, 120, 180];

const PERMANENT_AUTH_ERROR_RE = /invalid\s+(user\s*name|user|pass\s*word|pass|cred)|incorrect\s+(user\s*name|user|pass\s*word|pass|cred)|wrong\s+(user\s*name|user|pass\s*word|pass|cred)|bad\s+password|authentication\s+failed|login\s+failed|account\s+(is\s+|has\s+been\s+|was\s+)?(disabled|locked|expired|suspended)|not\s+registered|access\s+denied/i;
const TRANSIENT_AUTH_ERROR_RE = /maximum\s+login\s+limit|limit\s+reached|already\s+logged\s+in|too\s+many\s+(sessions|requests|attempts|logins)|try\s+again|server\s+(busy|error|unavailable)|timed?\s*out|temporary|please\s+wait|network\s+error/i;

let watchdogInFlight = false;

/**
 * Extracts pure hostname (without scheme, path, or :port) for valid Chromium match patterns.
 * Edge/Chrome forbids :port inside match patterns (e.g. *://host:8090/* throws Invalid match pattern).
 */
function extractHostname(portalValue) {
    const raw = (portalValue || "").trim();
    if (!raw) return "";
    try {
        const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        return new URL(withProto).hostname;
    } catch (e) {
        return raw
            .replace(/^https?:\/\//i, "")
            .split("/")[0]
            .split(":")[0]
            .trim();
    }
}

function normalizeHostPort(portalValue) {
    const raw = (portalValue || "").trim();
    if (!raw) return DEFAULT_PORTAL_IP;
    try {
        const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        return new URL(withProto).host || DEFAULT_PORTAL_IP;
    } catch (e) {
        return raw.replace(/^https?:\/\//i, "").split("/")[0].trim() || DEFAULT_PORTAL_IP;
    }
}

function clampRefreshMinutes(val) {
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 1) return DEFAULT_REFRESH_MINUTES;
    return Math.min(30, num);
}

/**
 * Service-worker-safe XML tag extractor (DOMParser is unavailable in MV3 service workers).
 * Handles both <![CDATA[...]]> and plain text nodes returned by Sophos.
 */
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

function classifyAuthMessage(msg) {
    const text = (msg || "").trim();
    if (!text) return "transient";
    if (TRANSIENT_AUTH_ERROR_RE.test(text)) return "transient";
    if (PERMANENT_AUTH_ERROR_RE.test(text)) return "permanent";
    return "transient";
}

function isSophosPortal(portalIp) {
    const host = extractHostname(portalIp).toLowerCase();
    return host === "rvce-fw.rvce.edu.in" || host === "172.16.0.4" || normalizeHostPort(portalIp).includes(":8090");
}

function getSophosBaseUrl(portalIp) {
    const hostPort = normalizeHostPort(portalIp);
    return `https://${hostPort}`;
}

function escapeSophosUsername(username) {
    return String(username || "").replace(/'/g, "''");
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal, cache: "no-store" });
    } finally {
        clearTimeout(timer);
    }
}

function updateToolbarBadge(statusCode) {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    try {
        if (statusCode === "LIVE" || statusCode === "RECONNECTED") {
            chrome.action.setBadgeText({ text: "ON" });
            chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
        } else if (statusCode === "RETRYING" || statusCode === "WAITING") {
            chrome.action.setBadgeText({ text: "..." });
            chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
        } else if (statusCode === "AUTH_ERROR") {
            chrome.action.setBadgeText({ text: "!" });
            chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
        } else {
            chrome.action.setBadgeText({ text: "" });
        }
    } catch (e) {}
}

function storageGet(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

function storageSet(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}

async function syncDynamicContentScript(portalIp) {
    if (!chrome.scripting || !chrome.scripting.registerContentScripts) return { ok: false };

    try {
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID, BRIDGE_SCRIPT_ID] });
        if (existing && existing.length > 0) {
            await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
            console.log("[RVCE Service Worker] Unregistered previous dynamic scripts.");
        }
    } catch (e) {
        console.log("[RVCE Service Worker] Script cleanup check:", e);
    }

    const hostname = extractHostname(portalIp);

    // Only register dynamic scripts if hostname is custom and not already covered by manifest matches
    if (hostname && !BUILTIN_HOSTNAMES.includes(hostname)) {
        const matchPattern = `*://${hostname}/*`;
        try {
            await chrome.scripting.registerContentScripts([
                {
                    id: SCRIPT_ID,
                    matches: [matchPattern],
                    js: ["content-script.js"],
                    runAt: "document_end",
                    persistAcrossSessions: true
                },
                {
                    id: BRIDGE_SCRIPT_ID,
                    matches: [matchPattern],
                    js: ["page-bridge.js"],
                    world: "MAIN",
                    runAt: "document_start",
                    persistAcrossSessions: true
                }
            ]);
            console.log(`[RVCE Service Worker] Registered dynamic content scripts for: ${matchPattern}`);
            return { ok: true, matchPattern };
        } catch (err) {
            console.log("[RVCE Service Worker] Dynamic script registration notice:", err);
            return { ok: false, error: err.message };
        }
    }

    return { ok: true, builtin: true };
}

async function scheduleWatchdogAlarm(refreshInterval, enabled) {
    if (!chrome.alarms) return;
    try {
        await chrome.alarms.clear(WATCHDOG_ALARM);
        if (!enabled) {
            await chrome.alarms.clear(RETRY_ALARM);
            return;
        }
        const periodInMinutes = clampRefreshMinutes(refreshInterval);
        chrome.alarms.create(WATCHDOG_ALARM, {
            delayInMinutes: 0.5,
            periodInMinutes
        });
        console.log(`[RVCE Service Worker] Watchdog alarm scheduled every ${periodInMinutes} min.`);
    } catch (e) {
        console.log("[RVCE Service Worker] Alarm schedule notice:", e);
    }
}

async function scheduleRetryAlarm(attemptNumber) {
    if (!chrome.alarms) return;
    const idx = Math.min(Math.max(0, attemptNumber - 1), TRANSIENT_BACKOFF_SECONDS.length - 1);
    const delaySec = TRANSIENT_BACKOFF_SECONDS[idx];
    // Chromium MV3 enforces >= 0.5 min (30s) minimum for chrome.alarms
    const delayInMinutes = Math.max(0.5, delaySec / 60);
    try {
        chrome.alarms.create(RETRY_ALARM, { delayInMinutes });
        console.log(`[RVCE Service Worker] Scheduled retry #${attemptNumber} in ${Math.round(delayInMinutes * 60)}s.`);
    } catch (e) {}
    return delaySec;
}

async function checkCaptivePortalRedirect() {
    // mode: "no-cors" + redirect: "manual" detects HTTP 302 captive portal hijack without needing extra host permissions
    const probes = [
        "http://connectivitycheck.gstatic.com/generate_204",
        "http://www.msftconnecttest.com/connecttest.txt"
    ];
    let sawRedirect = false;
    let sawReachable = false;
    for (const url of probes) {
        try {
            const res = await fetchWithTimeout(url, { method: "GET", mode: "no-cors", redirect: "manual" }, 4500);
            if (res.type === "opaqueredirect") {
                sawRedirect = true;
            } else {
                sawReachable = true;
            }
        } catch (e) {
            // Transient DNS/network failure on one probe; continue checking next probe
        }
    }
    if (sawRedirect) return "CAPTIVE_PORTAL";
    if (sawReachable) return "ONLINE";
    return "OFFLINE";
}

async function performSophosLogin(portalIp, username, password) {
    const baseUrl = getSophosBaseUrl(portalIp);
    const escapedUser = escapeSophosUsername(username);
    const body =
        `mode=191&username=${encodeURIComponent(escapedUser)}` +
        `&password=${encodeURIComponent(password)}` +
        `&a=${Date.now()}&producttype=0`;

    const res = await fetchWithTimeout(`${baseUrl}/login.xml`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body
    });
    const xml = await res.text();
    const status = extractXmlTag(xml, "status").toUpperCase();
    const message = extractXmlTag(xml, "message");
    return { status, message, raw: xml.slice(0, 200) };
}

async function performSophosKeepalive(portalIp, username) {
    const baseUrl = getSophosBaseUrl(portalIp);
    const escapedLower = escapeSophosUsername(username).toLowerCase();
    const url = `${baseUrl}/live?mode=192&username=${encodeURIComponent(escapedLower)}&a=${Date.now()}&producttype=0`;
    const res = await fetchWithTimeout(url, { method: "GET" });
    const xml = await res.text();
    const ack = extractXmlTag(xml, "ack").toLowerCase();
    const liveMessage = extractXmlTag(xml, "livemessage");
    return { ack, liveMessage, raw: xml.slice(0, 200) };
}

async function openPortalTabIfNeeded(portalIp) {
    if (!chrome.tabs || !chrome.tabs.query || !chrome.tabs.create) return;
    const hostname = extractHostname(portalIp);
    const hostPort = normalizeHostPort(portalIp);
    try {
        const tabs = await chrome.tabs.query({});
        const existing = tabs.find((t) => t.url && t.url.includes(hostname));
        if (existing) return;
        const targetUrl = isSophosPortal(portalIp)
            ? `https://${hostPort}/httpclient.html`
            : `https://${hostPort}/`;
        await chrome.tabs.create({ url: targetUrl, active: false });
    } catch (e) {
        console.log("[RVCE Service Worker] Portal tab open notice:", e);
    }
}

async function runWatchdogCheck(reason = "alarm", forceLoginProbe = false) {
    if (watchdogInFlight) return { status: "BUSY" };
    watchdogInFlight = true;

    try {
        const data = await storageGet([
            "username",
            "password",
            "portalIp",
            "refreshInterval",
            "sessionArmed",
            "lastKeepalive",
            "persistentMode",
            "backgroundKeepalive",
            "authLockedOut",
            "consecutiveFailures",
            "reconnectCount"
        ]);

        const portalIp = normalizeHostPort(data.portalIp || DEFAULT_PORTAL_IP);
        const bgEnabled = data.backgroundKeepalive !== false;
        if (!bgEnabled && reason === "alarm") {
            return { status: "DISABLED" };
        }

        if (!data.username || !data.password) {
            updateToolbarBadge("");
            await storageSet({ lastWatchdogStatus: "NO_CREDS", lastWatchdogTime: Date.now() });
            return { status: "NO_CREDS" };
        }

        if (data.authLockedOut === true && !forceLoginProbe) {
            updateToolbarBadge("AUTH_ERROR");
            return { status: "AUTH_ERROR", detail: "Locked out after invalid credentials. Re-save in popup." };
        }

        const isArmed =
            forceLoginProbe ||
            data.persistentMode === true ||
            (data.sessionArmed === true && (Date.now() - (data.lastKeepalive || 0) < SESSION_ARM_TTL_MS));

        if (!isArmed) {
            updateToolbarBadge("");
            await storageSet({ lastWatchdogStatus: "IDLE", lastWatchdogTime: Date.now() });
            return { status: "IDLE" };
        }

        if (!isSophosPortal(portalIp)) {
            // Fortinet relies on active /keepalive tab reloads; check connectivity and open tab if hijacked
            const probe = await checkCaptivePortalRedirect();
            if (probe === "CAPTIVE_PORTAL") {
                await openPortalTabIfNeeded(portalIp);
                updateToolbarBadge("RETRYING");
                await storageSet({ lastWatchdogStatus: "RETRYING", lastWatchdogTime: Date.now() });
                return { status: "RETRYING", detail: "Fortinet portal redirect detected; opened portal tab." };
            }
            updateToolbarBadge(probe === "ONLINE" ? "LIVE" : "RETRYING");
            await storageSet({
                lastWatchdogStatus: probe === "ONLINE" ? "LIVE" : "OFFLINE",
                lastKeepalive: probe === "ONLINE" ? Date.now() : (data.lastKeepalive || 0),
                lastWatchdogTime: Date.now()
            });
            return { status: probe };
        }

        // Sophos Watchdog Path
        let liveRes;
        try {
            liveRes = await performSophosKeepalive(portalIp, data.username);
        } catch (err) {
            const failures = (data.consecutiveFailures || 0) + 1;
            const retrySec = await scheduleRetryAlarm(failures);
            updateToolbarBadge("RETRYING");
            await storageSet({
                consecutiveFailures: failures,
                lastWatchdogStatus: "OFFLINE",
                lastWatchdogDetail: `Portal unreachable (${err.name || "network error"}). Retry in ${retrySec}s.`,
                lastWatchdogTime: Date.now()
            });
            return { status: "OFFLINE", detail: err.message || String(err) };
        }

        if (liveRes.ack === "ack") {
            if (chrome.alarms) await chrome.alarms.clear(RETRY_ALARM);
            updateToolbarBadge("LIVE");
            await storageSet({
                lastKeepalive: Date.now(),
                consecutiveFailures: 0,
                authLockedOut: false,
                lastWatchdogStatus: "LIVE",
                lastWatchdogDetail: "Sophos /live acknowledged (ack).",
                lastWatchdogTime: Date.now()
            });
            return { status: "LIVE", ack: "ack" };
        }

        if (liveRes.ack === "live_off") {
            const probe = await checkCaptivePortalRedirect();
            if (probe === "ONLINE") {
                if (chrome.alarms) await chrome.alarms.clear(RETRY_ALARM);
                updateToolbarBadge("LIVE");
                await storageSet({
                    lastKeepalive: Date.now(),
                    consecutiveFailures: 0,
                    authLockedOut: false,
                    lastWatchdogStatus: "LIVE",
                    lastWatchdogDetail: "Sophos live_off; internet probe OK.",
                    lastWatchdogTime: Date.now()
                });
                return { status: "LIVE", ack: "live_off" };
            }
            if (probe === "OFFLINE" && !forceLoginProbe) {
                const failures = (data.consecutiveFailures || 0) + 1;
                const retrySec = await scheduleRetryAlarm(failures);
                updateToolbarBadge("RETRYING");
                await storageSet({
                    consecutiveFailures: failures,
                    lastWatchdogStatus: "OFFLINE",
                    lastWatchdogDetail: `No internet response while live_off. Retry in ${retrySec}s.`,
                    lastWatchdogTime: Date.now()
                });
                return { status: "OFFLINE", ack: "live_off" };
            }
            // probe === "CAPTIVE_PORTAL" (or offline manual force check) -> fall through to re-login!
        }

        // Re-authenticate when ack is nack/login_again, live_off+CAPTIVE_PORTAL, or manual forceLoginProbe
        try {
            const loginRes = await performSophosLogin(portalIp, data.username, data.password);
            if (loginRes.status === "LIVE") {
                if (chrome.alarms) await chrome.alarms.clear(RETRY_ALARM);
                const nextCount = (data.reconnectCount || 0) + 1;
                updateToolbarBadge("RECONNECTED");
                await storageSet({
                    sessionArmed: true,
                    lastKeepalive: Date.now(),
                    consecutiveFailures: 0,
                    authLockedOut: false,
                    reconnectCount: nextCount,
                    lastWatchdogStatus: "RECONNECTED",
                    lastWatchdogDetail: loginRes.message || "Re-authenticated with Sophos.",
                    lastWatchdogTime: Date.now()
                });
                return { status: "RECONNECTED", message: loginRes.message };
            }

            if (loginRes.status === "CHALLENGE") {
                updateToolbarBadge("WAITING");
                await openPortalTabIfNeeded(portalIp);
                await storageSet({
                    lastWatchdogStatus: "CHALLENGE",
                    lastWatchdogDetail: "Portal requested interactive challenge. Check open portal tab.",
                    lastWatchdogTime: Date.now()
                });
                return { status: "CHALLENGE", message: loginRes.message };
            }

            const errKind = classifyAuthMessage(loginRes.message);
            if (errKind === "permanent") {
                if (chrome.alarms) await chrome.alarms.clear(RETRY_ALARM);
                updateToolbarBadge("AUTH_ERROR");
                await storageSet({
                    sessionArmed: false,
                    authLockedOut: true,
                    consecutiveFailures: 0,
                    lastWatchdogStatus: "AUTH_ERROR",
                    lastWatchdogDetail: loginRes.message || "Invalid credentials. Auto-login disarmed.",
                    lastWatchdogTime: Date.now()
                });
                return { status: "AUTH_ERROR", message: loginRes.message };
            }

            // Transient rejection (e.g. max login limit right after AP roam) -> keep armed and retry with backoff
            const failures = (data.consecutiveFailures || 0) + 1;
            const retrySec = await scheduleRetryAlarm(failures);
            updateToolbarBadge("RETRYING");
            await storageSet({
                consecutiveFailures: failures,
                lastWatchdogStatus: "RETRYING",
                lastWatchdogDetail: `${loginRes.message || "Transient portal rejection"}. Retry #${failures} in ${retrySec}s.`,
                lastWatchdogTime: Date.now()
            });
            return { status: "RETRYING", message: loginRes.message, retryInSec: retrySec };
        } catch (loginErr) {
            const failures = (data.consecutiveFailures || 0) + 1;
            const retrySec = await scheduleRetryAlarm(failures);
            updateToolbarBadge("RETRYING");
            await storageSet({
                consecutiveFailures: failures,
                lastWatchdogStatus: "RETRYING",
                lastWatchdogDetail: `Login request failed (${loginErr.name || "network error"}). Retry in ${retrySec}s.`,
                lastWatchdogTime: Date.now()
            });
            return { status: "RETRYING", detail: loginErr.message || String(loginErr) };
        }
    } finally {
        watchdogInFlight = false;
    }
}

async function broadcastClearSessionState() {
    if (!chrome.tabs || !chrome.tabs.query || !chrome.tabs.sendMessage) return;
    try {
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
            if (!tab.id) continue;
            chrome.tabs.sendMessage(tab.id, { action: "clearSessionState" }, () => {
                // Ignore tabs without content script attached
                void chrome.runtime.lastError;
            });
        }
    } catch (e) {}
}

chrome.runtime.onInstalled.addListener(() => {
    const version = chrome.runtime.getManifest().version;
    console.log(`RVCE WiFi Auto-Login Extension Installed/Updated: v${version}`);

    storageGet(["refreshInterval", "portalIp", "backgroundKeepalive", "persistentMode"]).then((result) => {
        const updates = {};
        if (!result.refreshInterval) updates.refreshInterval = DEFAULT_REFRESH_MINUTES;
        if (result.backgroundKeepalive === undefined) updates.backgroundKeepalive = true;
        if (result.persistentMode === undefined) updates.persistentMode = false;
        // Migrate legacy defaults to the latest official RVCE gateway
        if (!result.portalIp || result.portalIp === "172.16.0.2:1003" || result.portalIp === "172.16.0.4:8090") {
            updates.portalIp = DEFAULT_PORTAL_IP;
        }
        const effectivePortal = updates.portalIp || result.portalIp || DEFAULT_PORTAL_IP;
        const effectiveInterval = updates.refreshInterval || result.refreshInterval || DEFAULT_REFRESH_MINUTES;
        const effectiveBg = updates.backgroundKeepalive !== undefined ? updates.backgroundKeepalive : result.backgroundKeepalive;

        if (Object.keys(updates).length > 0) {
            storageSet(updates);
        }
        syncDynamicContentScript(effectivePortal);
        scheduleWatchdogAlarm(effectiveInterval, effectiveBg !== false);
    });
});

chrome.runtime.onStartup.addListener(() => {
    storageGet(["portalIp", "refreshInterval", "backgroundKeepalive"]).then((result) => {
        syncDynamicContentScript(result.portalIp || DEFAULT_PORTAL_IP);
        scheduleWatchdogAlarm(
            result.refreshInterval || DEFAULT_REFRESH_MINUTES,
            result.backgroundKeepalive !== false
        );
        runWatchdogCheck("startup", false);
    });
});

if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm && (alarm.name === WATCHDOG_ALARM || alarm.name === RETRY_ALARM)) {
            runWatchdogCheck(alarm.name, false);
        }
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return false;

    if (message.action === "updatePortalIp") {
        syncDynamicContentScript(message.portalIp).then(async (res) => {
            const data = await storageGet(["refreshInterval", "backgroundKeepalive"]);
            await scheduleWatchdogAlarm(
                message.refreshInterval || data.refreshInterval || DEFAULT_REFRESH_MINUTES,
                data.backgroundKeepalive !== false
            );
            sendResponse({ status: "synced", detail: res });
        });
        return true;
    }

    if (message.action === "runHealthCheckNow") {
        runWatchdogCheck("manual", Boolean(message.forceLoginProbe)).then((res) => {
            sendResponse(res);
        });
        return true;
    }

    if (message.action === "syncWatchdogSchedule") {
        storageGet(["refreshInterval", "backgroundKeepalive"]).then(async (data) => {
            await scheduleWatchdogAlarm(
                data.refreshInterval || DEFAULT_REFRESH_MINUTES,
                data.backgroundKeepalive !== false
            );
            sendResponse({ ok: true });
        });
        return true;
    }

    if (message.action === "clearSessionState") {
        if (chrome.alarms) chrome.alarms.clear(RETRY_ALARM);
        updateToolbarBadge("");
        broadcastClearSessionState().then(() => sendResponse({ ok: true }));
        return true;
    }

    if (message.action === "setToolbarState") {
        updateToolbarBadge(message.state);
        sendResponse({ ok: true });
        return false;
    }

    // Execute native script in the page's MAIN world context (bypasses isolated world limitations)
    if (message.action === "executeInMainWorld") {
        if (sender && sender.tab && sender.tab.id && chrome.scripting) {
            chrome.scripting.executeScript({
                target: { tabId: sender.tab.id },
                world: "MAIN",
                func: () => {
                    try {
                        window.onbeforeunload = null;
                        if (typeof submitRequest === "function") {
                            console.log("[RVCE Service Worker Main World] Calling submitRequest()");
                            submitRequest();
                            return;
                        }
                        const btn = document.getElementById("loginbutton") ||
                            document.querySelector("button[type='submit'], input[type='submit'], .button");
                        if (btn && btn.tagName !== "A") {
                            btn.click();
                            return;
                        }
                        const form = document.querySelector("form");
                        if (form) form.submit();
                    } catch (e) {
                        console.log("[RVCE Service Worker Main World] Execution notice:", e);
                    }
                }
            }).then(() => sendResponse({ status: "executed" }))
                .catch((err) => sendResponse({ status: "error", message: err.message }));
            return true;
        }
    }

    return false;
});
