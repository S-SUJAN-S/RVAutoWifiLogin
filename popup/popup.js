// RVCE WiFi Auto-Login Popup Controller (v2.5.0)
// Created by Mr. Shashanka Jois, CSE student at RVCE(batch 2027). email: shasedujois@gmail.com LinkedIn: https://www.linkedin.com/in/shashanka-jois-chessmate/

document.addEventListener("DOMContentLoaded", function () {
    const extVersionEl = document.getElementById("extVersion");
    if (extVersionEl && chrome.runtime && chrome.runtime.getManifest) {
        extVersionEl.textContent = `v${chrome.runtime.getManifest().version}`;
    }

    const DEFAULT_PORTAL_IP = "rvce-fw.rvce.edu.in:8090";
    const DEFAULT_REFRESH_MINUTES = 3;
    const BUILTIN_HOSTNAMES = ["rvce-fw.rvce.edu.in", "172.16.0.4", "172.16.0.2"];

    const usernameInput = document.getElementById("username");
    const passwordInput = document.getElementById("password");
    const portalIpInput = document.getElementById("portalIp");
    const resetIpButton = document.getElementById("resetIp");
    const presetRvceFwBtn = document.getElementById("presetRvceFw");
    const presetSophosBtn = document.getElementById("presetSophos");
    const presetFortinetBtn = document.getElementById("presetFortinet");
    const refreshIntervalInput = document.getElementById("refreshInterval");
    const backgroundKeepaliveInput = document.getElementById("backgroundKeepalive");
    const persistentModeInput = document.getElementById("persistentMode");
    const saveButton = document.getElementById("save");
    const clearButton = document.getElementById("clear");
    const checkNowButton = document.getElementById("checkNow");
    const statusText = document.getElementById("status");
    const watchdogBadge = document.getElementById("watchdogBadge");
    const watchdogDetail = document.getElementById("watchdogDetail");

    const ipWarningModal = document.getElementById("ipWarningModal");
    const confirmIpChangeBtn = document.getElementById("confirmIpChange");
    const cancelIpChangeBtn = document.getElementById("cancelIpChange");
    const modalBodyText = document.getElementById("modalBodyText");

    let savedPortalIp = DEFAULT_PORTAL_IP;

    function showStatus(text, isError = false) {
        statusText.textContent = text;
        if (isError) {
            statusText.style.background = "#fee2e2";
            statusText.style.color = "#b91c1c";
        } else {
            statusText.style.background = "#dcfce7";
            statusText.style.color = "#15803d";
        }
    }

    function formatRelativeTime(ts) {
        if (!ts) return "";
        const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diffSec < 60) return `${diffSec}s ago`;
        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return `${diffMin}m ago`;
        const diffHr = Math.floor(diffMin / 60);
        return `${diffHr}h ago`;
    }

    function renderWatchdogCard(data) {
        const st = data.lastWatchdogStatus || "IDLE";
        watchdogBadge.textContent = st;
        watchdogBadge.className = "health-pill";
        if (st === "LIVE" || st === "RECONNECTED") {
            watchdogBadge.classList.add("live");
        } else if (st === "RETRYING" || st === "OFFLINE" || st === "CHALLENGE") {
            watchdogBadge.classList.add("warn");
        } else if (st === "AUTH_ERROR") {
            watchdogBadge.classList.add("err");
        }

        const parts = [];
        if (data.lastWatchdogDetail) parts.push(data.lastWatchdogDetail);
        if (data.lastWatchdogTime) parts.push(`Last check: ${formatRelativeTime(data.lastWatchdogTime)}`);
        if (data.reconnectCount) parts.push(`Reconnects: ${data.reconnectCount}`);
        watchdogDetail.textContent = parts.length > 0 ? parts.join(" • ") : "No watchdog checks yet.";
    }

    function renderModalWarning(hostPort) {
        modalBodyText.textContent = "";
        const p1 = document.createElement("div");
        p1.append("You are modifying the Portal Gateway to ");
        const strongNew = document.createElement("strong");
        strongNew.textContent = hostPort;
        p1.append(strongNew, ".");

        const br = document.createElement("br");
        const p2 = document.createElement("div");
        p2.append("Standard RVCE campus portals are ");
        ["rvce-fw.rvce.edu.in:8090", "172.16.0.4:8090", "172.16.0.2:1003"].forEach((addr, idx) => {
            if (idx === 2) p2.append(", and ");
            else if (idx > 0) p2.append(", ");
            const s = document.createElement("strong");
            s.textContent = addr;
            p2.append(s);
        });
        p2.append(". Only proceed if your network uses this custom address.");

        modalBodyText.append(p1, br, p2);
    }

    function parsePortalInput(val) {
        const raw = (val || "").trim();
        if (!raw) return { hostPort: "", hostname: "" };
        try {
            const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
            const parsed = new URL(withProto);
            return {
                hostPort: parsed.host,
                hostname: parsed.hostname
            };
        } catch (e) {
            const cleaned = raw.replace(/^https?:\/\//i, "").split("/")[0].trim();
            return {
                hostPort: cleaned,
                hostname: cleaned.split(":")[0].trim()
            };
        }
    }

    function updatePresetHighlight(currentHostPort) {
        const hostname = parsePortalInput(currentHostPort).hostname;
        if (presetRvceFwBtn) presetRvceFwBtn.classList.toggle("active", hostname === "rvce-fw.rvce.edu.in");
        if (presetSophosBtn) presetSophosBtn.classList.toggle("active", hostname === "172.16.0.4");
        if (presetFortinetBtn) presetFortinetBtn.classList.toggle("active", hostname === "172.16.0.2");
    }

    function clampRefreshInterval(rawVal) {
        const num = parseInt(rawVal, 10);
        if (isNaN(num) || num < 1) return DEFAULT_REFRESH_MINUTES;
        return Math.min(30, num);
    }

    function loadSettings() {
        chrome.storage.local.get(
            [
                "username",
                "password",
                "refreshInterval",
                "portalIp",
                "backgroundKeepalive",
                "persistentMode",
                "lastWatchdogStatus",
                "lastWatchdogDetail",
                "lastWatchdogTime",
                "reconnectCount"
            ],
            function (data) {
                if (data.username || data.password) {
                    usernameInput.value = data.username || "";
                    passwordInput.value = data.password || "";
                    showStatus("Saved configuration loaded. Ready to connect.");
                    saveButton.textContent = "Update Settings";
                } else {
                    statusText.textContent = "Enter your RVCE WiFi credentials once and click Save.";
                    statusText.style.background = "#e0f2fe";
                    statusText.style.color = "#0369a1";
                }

                const parsedSaved = parsePortalInput(data.portalIp);
                savedPortalIp = parsedSaved.hostPort || DEFAULT_PORTAL_IP;
                portalIpInput.value = savedPortalIp;
                updatePresetHighlight(savedPortalIp);
                refreshIntervalInput.value = data.refreshInterval !== undefined
                    ? clampRefreshInterval(data.refreshInterval)
                    : DEFAULT_REFRESH_MINUTES;
                backgroundKeepaliveInput.checked = data.backgroundKeepalive !== false;
                persistentModeInput.checked = data.persistentMode === true;
                renderWatchdogCard(data);
            }
        );
    }

    loadSettings();

    if (presetRvceFwBtn) {
        presetRvceFwBtn.addEventListener("click", function () {
            portalIpInput.value = "rvce-fw.rvce.edu.in:8090";
            updatePresetHighlight("rvce-fw.rvce.edu.in:8090");
            showStatus("Selected RVCE Portal (rvce-fw.rvce.edu.in:8090). Click Save to apply.");
        });
    }

    if (presetSophosBtn) {
        presetSophosBtn.addEventListener("click", function () {
            portalIpInput.value = "172.16.0.4:8090";
            updatePresetHighlight("172.16.0.4:8090");
            showStatus("Selected Sophos IP (172.16.0.4:8090). Click Save to apply.");
        });
    }

    if (presetFortinetBtn) {
        presetFortinetBtn.addEventListener("click", function () {
            portalIpInput.value = "172.16.0.2:1003";
            updatePresetHighlight("172.16.0.2:1003");
            showStatus("Selected Fortinet (172.16.0.2:1003). Click Save to apply.");
        });
    }

    resetIpButton.addEventListener("click", function () {
        portalIpInput.value = DEFAULT_PORTAL_IP;
        updatePresetHighlight(DEFAULT_PORTAL_IP);
        showStatus("Portal reset to official RVCE gateway: " + DEFAULT_PORTAL_IP);
    });

    portalIpInput.addEventListener("input", function () {
        updatePresetHighlight(portalIpInput.value);
    });

    function syncBackgroundPortal(portalIpToSave, refreshInterval) {
        if (chrome.runtime && chrome.runtime.sendMessage) {
            chrome.runtime.sendMessage(
                { action: "updatePortalIp", portalIp: portalIpToSave, refreshInterval },
                function (resp) {
                    if (resp && resp.detail && resp.detail.ok === false) {
                        showStatus("Warning: Could not register custom portal script (" + (resp.detail.error || "unknown") + ").", true);
                    } else {
                        showStatus(`Saved! Portal: ${portalIpToSave} • Interval: ${refreshInterval}m`);
                    }
                }
            );
        }
    }

    function executeSave(parsedPortal) {
        const username = usernameInput.value.trim();
        const password = passwordInput.value.trim();
        const refreshInterval = clampRefreshInterval(refreshIntervalInput.value);
        const backgroundKeepalive = Boolean(backgroundKeepaliveInput.checked);
        const persistentMode = Boolean(persistentModeInput.checked);

        refreshIntervalInput.value = refreshInterval;

        const portalIpToSave = parsedPortal.hostPort || DEFAULT_PORTAL_IP;
        const hostname = parsedPortal.hostname || "rvce-fw.rvce.edu.in";

        savedPortalIp = portalIpToSave;
        portalIpInput.value = portalIpToSave;
        updatePresetHighlight(portalIpToSave);

        chrome.storage.local.set(
            {
                username,
                password,
                refreshInterval,
                portalIp: portalIpToSave,
                backgroundKeepalive,
                persistentMode,
                authLockedOut: false,
                consecutiveFailures: 0
            },
            function () {
                showStatus(`Saved! Portal: ${portalIpToSave} • Interval: ${refreshInterval}m`);
                saveButton.textContent = "Update Settings";

                // Match patterns MUST NOT include :port
                if (!BUILTIN_HOSTNAMES.includes(hostname) && chrome.permissions && chrome.permissions.request) {
                    chrome.permissions.request(
                        { origins: [`*://${hostname}/*`] },
                        function (granted) {
                            if (chrome.runtime.lastError) {
                                console.log("[RVCE Popup] Permission error:", chrome.runtime.lastError.message);
                            }
                            if (granted) {
                                syncBackgroundPortal(portalIpToSave, refreshInterval);
                            } else {
                                showStatus(`Saved credentials, but permission for ${hostname} was denied.`, true);
                            }
                        }
                    );
                } else {
                    syncBackgroundPortal(portalIpToSave, refreshInterval);
                }
            }
        );
    }

    saveButton.addEventListener("click", function () {
        const username = usernameInput.value.trim();
        const password = passwordInput.value.trim();
        const parsed = parsePortalInput(portalIpInput.value);
        const currentEnteredIp = parsed.hostPort || DEFAULT_PORTAL_IP;
        const hostname = parsed.hostname || "rvce-fw.rvce.edu.in";

        if (!username || !password) {
            showStatus("Please enter both username and password before saving.", true);
            return;
        }

        if (!BUILTIN_HOSTNAMES.includes(hostname) && currentEnteredIp !== savedPortalIp) {
            renderModalWarning(currentEnteredIp);
            ipWarningModal.classList.remove("hidden");
            return;
        }

        executeSave(parsed.hostPort ? parsed : parsePortalInput(DEFAULT_PORTAL_IP));
    });

    confirmIpChangeBtn.addEventListener("click", function () {
        ipWarningModal.classList.add("hidden");
        const parsed = parsePortalInput(portalIpInput.value);
        executeSave(parsed.hostPort ? parsed : parsePortalInput(DEFAULT_PORTAL_IP));
    });

    cancelIpChangeBtn.addEventListener("click", function () {
        ipWarningModal.classList.add("hidden");
        portalIpInput.value = savedPortalIp;
        updatePresetHighlight(savedPortalIp);
        showStatus("Retained previous Portal Gateway: " + savedPortalIp);
    });

    checkNowButton.addEventListener("click", function () {
        checkNowButton.disabled = true;
        checkNowButton.textContent = "Checking...";
        chrome.runtime.sendMessage({ action: "runHealthCheckNow", forceLoginProbe: true }, function () {
            void chrome.runtime.lastError;
            chrome.storage.local.get(
                ["lastWatchdogStatus", "lastWatchdogDetail", "lastWatchdogTime", "reconnectCount"],
                function (data) {
                    renderWatchdogCard(data);
                    checkNowButton.disabled = false;
                    checkNowButton.textContent = "Check / Reconnect Now";
                }
            );
        });
    });

    clearButton.addEventListener("click", function () {
        chrome.storage.local.remove(
            [
                "username",
                "password",
                "sessionArmed",
                "portalIp",
                "authLockedOut",
                "consecutiveFailures",
                "lastKeepalive",
                "lastWatchdogStatus",
                "lastWatchdogDetail",
                "lastWatchdogTime"
            ],
            function () {
                usernameInput.value = "";
                passwordInput.value = "";
                portalIpInput.value = DEFAULT_PORTAL_IP;
                savedPortalIp = DEFAULT_PORTAL_IP;
                updatePresetHighlight(DEFAULT_PORTAL_IP);
                refreshIntervalInput.value = DEFAULT_REFRESH_MINUTES;
                backgroundKeepaliveInput.checked = true;
                persistentModeInput.checked = false;
                saveButton.textContent = "Save Settings";
                renderWatchdogCard({ lastWatchdogStatus: "IDLE" });
                showStatus("Saved credentials and custom portal settings cleared.");

                if (chrome.runtime && chrome.runtime.sendMessage) {
                    chrome.runtime.sendMessage({ action: "clearSessionState" });
                    chrome.runtime.sendMessage({ action: "updatePortalIp", portalIp: DEFAULT_PORTAL_IP });
                }
            }
        );
    });
});
