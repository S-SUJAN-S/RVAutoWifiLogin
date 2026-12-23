// RVCE WiFi Auto-Login Page Bridge (Main World Context) (v2.5.0)
// Created by Mr. Shashanka Jois, CSE student at RVCE(batch 2027). email: shasedujois@gmail.com LinkedIn: https://www.linkedin.com/in/shashanka-jois-chessmate/

(function () {
  "use strict";

  // Idempotency guard: prevent duplicate listeners if loaded via both manifest MAIN world and DOM bridge
  if (window.__rvcePageBridgeInitialized) {
    return;
  }
  window.__rvcePageBridgeInitialized = true;
  try {
    if (document.documentElement) {
      document.documentElement.dataset.rvceBridgeReady = "1";
    }
  } catch (e) {}

  console.log("[RVCE Page Bridge v2.5.0] Initialized in page main world context.");

  // Sophos's httpclient.js assigns window.onbeforeunload AFTER document_start.
  // Clear it now AND again on DOMContentLoaded/load/beforeunload/actions.
  function neutralizeUnloadLogout() {
    try {
      window.onbeforeunload = null;
    } catch (e) {}
  }

  neutralizeUnloadLogout();
  document.addEventListener("DOMContentLoaded", neutralizeUnloadLogout);
  window.addEventListener("load", neutralizeUnloadLogout);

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

  function dispatchRefreshResult(detail) {
    window.dispatchEvent(new CustomEvent("RVCE_LIVE_REFRESH_RESULT", { detail }));
  }

  // Handle Login Event from isolated content script (no passwords cross this bridge)
  window.addEventListener("RVCE_TRIGGER_LOGIN", function () {
    neutralizeUnloadLogout();
    console.log("[RVCE Page Bridge] Received RVCE_TRIGGER_LOGIN event.");

    // 1. Sophos Native Method
    try {
      if (typeof submitRequest === "function") {
        console.log("[RVCE Page Bridge] Invoking native Sophos submitRequest()...");
        submitRequest();
        return;
      }
    } catch (err) {
      console.log("[RVCE Page Bridge] submitRequest call error:", err);
    }

    // 2. Generic Portal Fallback (standard buttons / form submit)
    try {
      const submitBtn = document.querySelector(
        "button[type='submit'], input[type='submit'], #submit, #loginbutton, .button"
      );
      if (submitBtn && submitBtn.tagName !== "A") {
        submitBtn.click();
        return;
      }
      const form = document.querySelector("form");
      if (form) {
        form.submit();
      }
    } catch (e) {
      console.log("[RVCE Page Bridge] Submit fallback notice:", e);
    }
  });

  // Handle Keepalive Refresh Event from isolated content script
  window.addEventListener("RVCE_TRIGGER_REFRESH", function (ev) {
    neutralizeUnloadLogout();
    console.log("[RVCE Page Bridge] Received RVCE_TRIGGER_REFRESH event.");

    const isSophos =
      window.location.href.includes("httpclient.html") ||
      Boolean(document.getElementById("loginbutton"));

    if (isSophos) {
      const fallbackUser = (document.getElementById("username") || {}).value || "";
      const rawUser = (ev && ev.detail && ev.detail.username) ? ev.detail.username : fallbackUser;
      const escapedLower = String(rawUser).replace(/'/g, "''").toLowerCase();
      const pingUrl = `/live?mode=192&username=${encodeURIComponent(escapedLower)}&a=${Date.now()}&producttype=0`;

      fetch(pingUrl, { method: "GET", cache: "no-store" })
        .then((res) => res.text())
        .then((xml) => {
          const ack = extractXmlTag(xml, "ack").toLowerCase();
          const message = extractXmlTag(xml, "livemessage");
          if (ack === "ack" || ack === "live_off") {
            window.dispatchEvent(new CustomEvent("RVCE_LIVE_REFRESH_OK"));
          }
          dispatchRefreshResult({ ok: true, ack, message });
        })
        .catch((err) => {
          // Fallback to native Sophos sendLiveRequest() if fetch encountered an issue
          try {
            if (typeof sendLiveRequest === "function" && fallbackUser) {
              sendLiveRequest();
              dispatchRefreshResult({ ok: false, ack: "fallback", message: err.message || "fetch error" });
              return;
            }
          } catch (e) {}
          dispatchRefreshResult({ ok: false, ack: "error", message: err.message || "network error" });
        });
      return;
    }

    // Non-Sophos (Fortinet / generic keepalive page)
    try {
      window.location.reload();
    } catch (e) {}
  });
})();
