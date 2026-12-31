(function () {
  "use strict";
  // Same email rule as functions/api/subscribe.js
  var EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
  var SITEKEY_RE = /^[0-9A-Za-z_-]{10,200}$/;
  var configPromise = null;
  var turnstileScript = null;

  function loadConfig() {
    if (configPromise) return configPromise;
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 8000);
    var attempt = fetch("/api/subscribe", {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.ok ? res.json() : null;
    }).catch(function () {
      return null;
    }).then(function (cfg) {
      clearTimeout(timer);
      if (!cfg || typeof cfg !== "object") {
        configPromise = null;
        return {};
      }
      return cfg;
    });
    configPromise = attempt;
    return attempt;
  }

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (turnstileScript) return turnstileScript;
    turnstileScript = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error("turnstile")); };
      document.head.appendChild(script);
    });
    return turnstileScript;
  }

  var forms = document.querySelectorAll("form.signup-form");
  Array.prototype.forEach.call(forms, function (form) {
    var status = form.querySelector(".signup-status");
    var button = form.querySelector("button");
    var mount = form.querySelector(".signup-turnstile");
    var widgetId;
    var turnstileOn = false;

    function ensureTurnstile(cfg) {
      if (turnstileOn || !cfg || cfg.turnstile !== true || !SITEKEY_RE.test(cfg.sitekey || "")) {
        return Promise.resolve();
      }
      turnstileOn = true;
      if (!mount) return Promise.resolve();
      mount.hidden = false;
      return loadTurnstile().then(function () {
        if (widgetId !== undefined) return;
        widgetId = window.turnstile.render(mount, {
          sitekey: cfg.sitekey,
          action: "subscribe",
          "error-callback": function () {
            status.textContent = "The spam check failed to load. Please refresh the page.";
          }
        });
      }).catch(function () {
        status.textContent = "The spam check could not load. Please refresh the page.";
      });
    }

    loadConfig().then(ensureTurnstile);

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var email = form.elements.email.value.trim();
      if (!email) { status.textContent = "Please enter your email address."; return; }
      if (email.length > 254 || !EMAIL_RE.test(email)) { status.textContent = "Please enter a valid email address."; return; }
      button.disabled = true;
      status.textContent = "Sending…";
      var sent = false;
      loadConfig().then(ensureTurnstile).then(function () {
        var token = "";
        if (turnstileOn) {
          token = widgetId !== undefined && window.turnstile ? (window.turnstile.getResponse(widgetId) || "") : "";
          if (!token) {
            status.textContent = "Please complete the spam check and try again.";
            return;
          }
        }
        var payload = {
          email: email,
          website: form.elements.website ? form.elements.website.value : "",
          page: location.pathname
        };
        if (token) payload["cf-turnstile-response"] = token;
        sent = true;
        return fetch("/api/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        }).then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (body) {
            if (res.ok && body.ok) {
              form.reset();
              status.textContent = "Done. Check your inbox (and spam) for the cheat sheet link.";
            } else {
              status.textContent = body.error || "Sorry, something went wrong. Please try again later.";
            }
          });
        });
      }).catch(function () {
        status.textContent = "Sorry, something went wrong. Please try again later.";
      }).then(function () {
        button.disabled = false;
        if (sent && widgetId !== undefined && window.turnstile) window.turnstile.reset(widgetId);
      });
    });
  });
})();
