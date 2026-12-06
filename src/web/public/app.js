// Second Ear landing: "Call from browser" with the Twilio Voice JS SDK (served from /static).
// No inline script (strict CSP). The access token is never logged or stored.
(function () {
  "use strict";

  var btn = document.getElementById("call-btn");
  var statusEl = document.getElementById("status");
  var timerEl = document.getElementById("timer");
  var micEl = document.getElementById("mic-level");
  var errorEl = document.getElementById("error");
  var capacityEl = document.getElementById("capacity");
  var langEl = document.getElementById("lang");
  var panelEl = document.getElementById("call-panel");
  var availEl = document.getElementById("avail");
  if (!btn || !statusEl) return;

  var device = null;
  var call = null;
  var startedAt = 0;
  var timer = null;
  var busy = false;
  var phase = "checking";
  var netError = false; // true while the current "error" phase came from refreshStatus only

  // Visual call phase: checking | unavailable | ready | connecting | connected | ended | error.
  // Drives the status dot and the 4-step progress bar (CSS reads data-phase / aria-current).
  var STAGES = ["ready", "connecting", "connected", "ended"];
  function setPhase(next) {
    phase = next;
    netError = false;
    if (!panelEl) return;
    panelEl.setAttribute("data-phase", next);
    var at = STAGES.indexOf(next);
    var items = panelEl.querySelectorAll(".stages li");
    for (var i = 0; i < items.length; i++) {
      var idx = STAGES.indexOf(items[i].getAttribute("data-stage"));
      items[i].classList.toggle("done", at >= 0 && idx < at);
      if (at >= 0 && idx === at) items[i].setAttribute("aria-current", "step");
      else items[i].removeAttribute("aria-current");
    }
  }
  function setAvail(text, kind) {
    if (!availEl) return;
    availEl.textContent = text;
    availEl.className = "pill " + kind;
  }

  function setStatus(text) {
    statusEl.textContent = text;
  }
  function showError(text) {
    if (!errorEl) return;
    errorEl.textContent = text || "";
    errorEl.classList.toggle("hidden", !text);
  }
  function setMic(level) {
    if (micEl) micEl.style.width = Math.min(100, Math.round(level * 140)) + "%";
  }
  function setButton(mode) {
    if (mode === "hangup") {
      btn.textContent = "Hang up";
      btn.classList.add("hangup");
      btn.disabled = false;
    } else {
      btn.textContent = "Call from browser";
      btn.classList.remove("hangup");
      btn.disabled = mode === "disabled";
    }
  }
  function tick() {
    var sec = Math.floor((Date.now() - startedAt) / 1000);
    timerEl.textContent = Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  }
  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function applyStatus(s) {
    var open = s && s.open === true;
    var browser = s && s.browser === true;
    if (capacityEl) capacityEl.classList.toggle("hidden", open);
    if (!open) setAvail("Full today", "warn");
    else if (!browser) setAvail("Unavailable", "warn");
    else setAvail("Open", "ok");
    if (call || busy) return;
    if (!open) {
      setButton("disabled");
      setPhase("unavailable");
      setStatus("Demo capacity reached for today.");
    } else if (!browser) {
      setButton("disabled");
      setPhase("unavailable");
      setStatus("Browser calls are unavailable right now. Please use the phone number.");
    } else {
      setButton("call");
      // Keep the "call ended" / error message visible; the button is ready again either way.
      // ...unless the only error was a failed status refresh: then the server is back, so reset.
      if ((phase !== "ended" && phase !== "error") || netError) {
        setPhase("ready");
        setStatus("Ready.");
      }
    }
  }

  function refreshStatus() {
    return fetch("/api/status", { cache: "no-store" })
      .then(function (r) {
        return r.json();
      })
      .then(applyStatus)
      .catch(function () {
        setAvail("Offline", "warn");
        if (!call && !busy) {
          setPhase("error");
          netError = true;
          setStatus("Could not reach the server.");
        }
      });
  }

  function micError(err) {
    var name = err && err.name;
    if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
      return "Microphone access was blocked. Allow the microphone for this site in your browser's address bar, then try again.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone found. Connect a headset or microphone and try again.";
    }
    return "Could not open the microphone (" + (name || "unknown error") + ").";
  }

  // Ask for the mic first so a refusal gets a clear message before any token is spent.
  function checkMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject({ name: "NotSupported", message: "This browser cannot use the microphone here (HTTPS required)." });
    }
    return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      stream.getTracks().forEach(function (t) {
        t.stop();
      });
    });
  }

  function fetchToken() {
    var payload = { lang: langEl && langEl.value === "id-ID" ? "id-ID" : "en-US" };
    if (window.turnstile && typeof window.turnstile.getResponse === "function") {
      payload.turnstile = window.turnstile.getResponse() || "";
    }
    return fetch("/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then(function (r) {
      return r
        .json()
        .catch(function () {
          // Not JSON (proxy error page, network glitch): show a friendly message, not a parse error.
          return {};
        })
        .then(function (body) {
          if (!r.ok || !body || typeof body.token !== "string") {
            var friendly =
              body && typeof body.message === "string" && body.message
                ? body.message
                : r.status === 400
                  ? "Something went wrong with the request. Please reload the page and try again."
                  : "Could not start the call right now (HTTP " + r.status + "). Please try again in a moment.";
            var e = new Error(friendly);
            e.status = r.status;
            throw e;
          }
          return { token: body.token, lang: payload.lang };
        });
    });
  }

  function ended(message, failed) {
    setPhase(failed ? "error" : "ended");
    stopTimer();
    setMic(0);
    call = null;
    if (device) {
      device.destroy();
      device = null;
    }
    if (window.turnstile && typeof window.turnstile.reset === "function") window.turnstile.reset();
    setStatus(message || "Call ended.");
    refreshStatus();
  }

  function start() {
    if (busy) return;
    if (!window.Twilio || !window.Twilio.Device) {
      showError("The calling library did not load. Please reload the page.");
      return;
    }
    busy = true;
    showError("");
    setButton("disabled");
    setPhase("connecting");
    timerEl.textContent = "0:00";
    setStatus("Requesting microphone…");
    checkMic()
      .catch(function (err) {
        throw { mic: true, message: err && err.message && err.name === "NotSupported" ? err.message : micError(err) };
      })
      .then(function () {
        setStatus("Connecting…");
        return fetchToken();
      })
      .then(function (t) {
        device = new window.Twilio.Device(t.token, { closeProtection: true, logLevel: "error", codecPreferences: ["opus", "pcmu"] });
        device.on("error", function (err) {
          showError("Call error: " + ((err && err.message) || "unknown"));
        });
        if (device.audio) {
          device.audio.outgoing(false);
          device.audio.incoming(false);
          device.audio.disconnect(false);
        }
        return device.connect({ params: { lang: t.lang } });
      })
      .then(function (c) {
        call = c;
        busy = false;
        setButton("hangup");
        setStatus("Ringing…");
        c.on("accept", function () {
          startedAt = Date.now();
          tick();
          timer = setInterval(tick, 1000);
          setPhase("connected");
          setStatus("Connected. Tell the intake what you want to do.");
        });
        c.on("volume", function (input) {
          setMic(input);
        });
        c.on("warning", function (name) {
          if (name === "constant-audio-input-level") setStatus("We can't hear your microphone. Check that it is not muted.");
        });
        c.on("disconnect", function () {
          ended("Call ended. If the coach spelled a receipt code, open /r/<code>.");
        });
        c.on("cancel", function () {
          ended("Call cancelled.");
        });
        c.on("reject", function () {
          ended("Call rejected.", true);
        });
        c.on("error", function (err) {
          showError("Call error: " + ((err && err.message) || "unknown"));
        });
      })
      .catch(function (err) {
        busy = false;
        if (err && err.mic) {
          showError(err.message);
          setPhase("error");
          setStatus("Microphone needed.");
          setButton("call");
          return;
        }
        if (err && (err.code === 31402 || err.code === 31208 || err.name === "NotAllowedError")) {
          showError(micError({ name: "NotAllowedError" }));
        } else {
          showError((err && err.message) || "Could not start the call.");
        }
        ended("Not connected.", true);
      });
  }

  btn.addEventListener("click", function () {
    if (call) {
      call.disconnect();
      return;
    }
    start();
  });

  refreshStatus();
  setInterval(function () {
    if (!call && !busy) refreshStatus();
  }, 60000);
})();
