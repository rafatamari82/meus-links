(function () {
  "use strict";
  // Panel in English (Ajustes > Idioma): the few texts this script writes itself.
  var EN = {"Link copiado": "Link copied", "Copiado": "Copied", "No iPhone, primeiro adicione o Gringa Ads à Tela de Início e abra pelo ícone. Depois toque aqui.": "On iPhone, first add Gringa Ads to the Home Screen and open it from the icon. Then tap here.", "Este navegador não aceita notificações. Use o Chrome no Android ou o app instalado no iPhone.": "This browser doesn't support notifications. Use Chrome on Android or the installed app on iPhone.", "Os avisos deste celular foram desligados. Toque em Ativar para ligar de novo.": "Alerts on this phone were turned off. Tap Turn on to turn them on again.", "Recebendo avisos de venda": "Receiving sale alerts", "Ativado ✓": "On ✓", "Avisos ativados neste celular": "Alerts on for this phone", "Pedindo permissão…": "Asking for permission…", "Você não permitiu as notificações. Libere nas configurações do aparelho e tente de novo.": "You didn't allow notifications. Allow them in the device settings and try again.", "Não consegui ativar: ": "Couldn't turn on: ", "erro": "error"};
  function T(s) { return document.documentElement.lang === "en" && EN[s] ? EN[s] : s; }
  var live = function (msg) {
    var el = document.getElementById("live");
    if (el) { el.textContent = ""; setTimeout(function () { el.textContent = msg; }, 30); }
  };
  function copy(text, btn) {
    var done = function () {
      live(T("Link copiado"));
      if (!btn) return;
      btn.classList.add("is-done");
      if (btn.hasAttribute("data-tip")) {
        btn.classList.remove("is-done");
        btn.setAttribute("data-tip", "Copiado!");
        btn.classList.add("tip-show");
        clearTimeout(btn._tipT);
        btn._tipT = setTimeout(function () { btn.setAttribute("data-tip", "Copiar"); btn.classList.remove("tip-show"); }, 1600);
        return;
      }
      var old = btn.textContent;
      btn.textContent = T("Copiado");
      setTimeout(function () { btn.textContent = old; btn.classList.remove("is-done"); }, 2000);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(text); done(); });
    } else { fallback(text); done(); }
  }
  function fallback(text) {
    var t = document.createElement("textarea");
    t.value = text; t.setAttribute("readonly", ""); t.className = "sr-only";
    document.body.appendChild(t); t.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(t);
  }
  // "i" tips: open on tap/click/Enter, close on a second tap, a tap elsewhere or Esc.
  function closeTips(except) {
    document.querySelectorAll("[data-info][aria-expanded=true]").forEach(function (b) {
      if (b === except) return;
      b.setAttribute("aria-expanded", "false");
      var p = document.getElementById(b.getAttribute("aria-controls")); if (p) p.hidden = true;
    });
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-info]");
    if (!b) { if (!e.target.closest(".info-pop")) closeTips(); return; }
    e.preventDefault();
    closeTips(b);
    var p = document.getElementById(b.getAttribute("aria-controls"));
    if (!p) return;
    var open = b.getAttribute("aria-expanded") !== "true";
    b.setAttribute("aria-expanded", String(open));
    p.hidden = !open;
    if (open) {
      p.removeAttribute("data-edge");
      var r = p.getBoundingClientRect();
      if (r.right > window.innerWidth - 8) p.setAttribute("data-edge", "right");
      else if (r.left < 8) p.setAttribute("data-edge", "left");
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    var open = document.querySelector("[data-info][aria-expanded=true]");
    if (open) { closeTips(); open.focus(); }
  });
  // Weekday chart: "Sábado: 13 vendas · R$ 3.420,00" above the bar, on hover, tap or keyboard focus.
  function wkShow(g) {
    var wrap = g.closest(".wk-wrap"), tip = wrap && wrap.querySelector(".wk-tip");
    if (!tip) return;
    var bar = g.querySelector("rect:not(.wk-hit)"), wr = wrap.getBoundingClientRect(), br = bar.getBoundingClientRect();
    tip.textContent = g.getAttribute("data-wk-tip");
    tip.hidden = false;
    tip.style.left = (br.left + br.width / 2 - wr.left) + "px";
    tip.style.top = (br.top - wr.top - 30) + "px";
  }
  function wkHide(g) { var t = g && g.closest(".wk-wrap") && g.closest(".wk-wrap").querySelector(".wk-tip"); if (t) t.hidden = true; }
  document.addEventListener("mouseover", function (e) { var g = e.target.closest && e.target.closest("[data-wk-tip]"); if (g) wkShow(g); });
  document.addEventListener("mouseout", function (e) { var g = e.target.closest && e.target.closest("[data-wk-tip]"); if (g && !g.contains(e.relatedTarget)) wkHide(g); });
  document.addEventListener("focusin", function (e) { if (e.target.matches && e.target.matches("[data-wk-tip]")) wkShow(e.target); });
  document.addEventListener("focusout", function (e) { if (e.target.matches && e.target.matches("[data-wk-tip]")) wkHide(e.target); });
  document.addEventListener("click", function (e) {
    var r = e.target.closest("[data-refresh]");
    if (r) { r.classList.add("is-loading"); r.setAttribute("aria-busy", "true"); }
  });
  document.addEventListener("click", function (e) {
    var c = e.target.closest("[data-copy]");
    if (c) { e.preventDefault(); copy(c.getAttribute("data-copy"), c); return; }
    var o = e.target.closest("[data-open]");
    if (o) {
      var d = document.getElementById(o.getAttribute("data-open"));
      if (d && d.showModal) { d.showModal(); var f = d.querySelector("[autofocus]") || d.querySelector("input:not([type=hidden])"); if (f) f.focus(); }
      return;
    }
    var x = e.target.closest("[data-close]");
    if (x) { var dlg = x.closest("dialog"); if (dlg) dlg.close(); }
  });
  document.addEventListener("submit", function (e) {
    var f = e.target;
    var msg = f.getAttribute("data-confirm");
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    var b = f.querySelector("button[type=submit]");
    if (b) { b.setAttribute("aria-busy", "true"); b.classList.add("is-loading"); }
    var cp = f.querySelector("[data-copy-after]");
    try { sessionStorage.setItem("copyAfter", cp && cp.checked ? "1" : "0"); } catch (err) {}
  });
  document.addEventListener("change", function (e) {
    if (e.target.matches("[data-autosubmit]")) e.target.form.submit();
    if (e.target.matches("[data-geo-mode]")) {
      var picker = e.target.closest("details").querySelector(".geo-picker");
      if (picker) picker.hidden = e.target.value === "off";
    }
    if (e.target.matches("[data-network]")) {
      var opt = e.target.selectedOptions[0];
      var inp = e.target.form.querySelector("[name=sub_param]");
      if (opt && inp) inp.value = opt.getAttribute("data-param") || "";
    }
    if (e.target.matches("[data-range-preset]")) {
      var box2 = e.target.form.querySelector(".range-custom");
      if (box2) box2.hidden = e.target.value !== "custom";
      if (e.target.value !== "custom") e.target.form.submit();
    } else if (e.target.matches("[data-autosubmit-select]")) {
      e.target.form.submit();
    }
    if (e.target.matches("input[name=geo_countries]")) {
      var box = e.target.closest(".geo-picker");
      var n = box.querySelectorAll("input[name=geo_countries]:checked").length;
      var out = box.querySelector("[data-geo-count]");
      if (out) out.textContent = n;
    }
  });
  document.addEventListener("input", function (e) {
    if (!e.target.matches("[data-geo-filter]")) return;
    var q = e.target.value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    e.target.closest(".geo-picker").querySelectorAll(".geo-item").forEach(function (item) {
      var name = item.getAttribute("data-name").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      item.hidden = q && name.indexOf(q) < 0;
    });
  });
  // App Cutti: service worker and push notifications.
  var canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if ("serviceWorker" in navigator && document.body && document.body.classList.contains("panel")) {
    navigator.serviceWorker.register("/sw.js").catch(function () {});
  }
  // Faster taps: start loading a panel page when the finger touches its link (or the mouse rests on it).
  var PREFETCH = /^\/(results|sales|links|tracking|integrations|domains|settings)\/?$/;
  var prefetched = {};
  function prefetch(ev) {
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    var a = ev.target && ev.target.closest && ev.target.closest("a[href]");
    if (!sw || !a || a.target || a.hasAttribute("download") || a.origin !== location.origin) return;
    if (!PREFETCH.test(a.pathname) || a.href === location.href) return;
    var now = Date.now();
    if (prefetched[a.href] && now - prefetched[a.href] < 6000) return;
    prefetched[a.href] = now;
    sw.postMessage({ type: "prefetch", url: a.href });
  }
  if ("serviceWorker" in navigator && document.body && document.body.classList.contains("panel")) {
    document.addEventListener("touchstart", prefetch, { passive: true, capture: true });
    document.addEventListener("mousedown", prefetch, { capture: true });
    var hoverTimer = null;
    document.addEventListener("mouseover", function (ev) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(function () { prefetch(ev); }, 80);
    }, { capture: true });
  }

  function keyBytes(k) {
    var s = atob(k.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((k.length + 3) % 4));
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a;
  }
  function deviceLabel() {
    var ua = navigator.userAgent;
    if (/iphone/i.test(ua)) return "iPhone";
    if (/ipad/i.test(ua)) return "iPad";
    if (/android/i.test(ua)) return "Android";
    if (/mac/i.test(ua)) return "Mac";
    if (/windows/i.test(ua)) return "Windows";
    return "Aparelho";
  }
  function setupPush() {
    var form = document.querySelector("[data-push]");
    if (!form) return;
    var btn = form.querySelector("[data-push-enable]");
    var status = form.querySelector("[data-push-status]");
    var ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    var standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone;
    if (!canPush) {
      btn.disabled = true;
      status.textContent = ios && !standalone
        ? T("No iPhone, primeiro adicione o Gringa Ads à Tela de Início e abra pelo ícone. Depois toque aqui.")
        : T("Este navegador não aceita notificações. Use o Chrome no Android ou o app instalado no iPhone.");
      return;
    }
    // Already on for this phone? Say so (instead of always offering "Ativar") and re-send the address to the server.
    if (window.Notification && Notification.permission === "granted") {
      navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
        if (!sub) {
          status.textContent = T("Os avisos deste celular foram desligados. Toque em Ativar para ligar de novo.");
          return;
        }
        var j = sub.toJSON(), body = new URLSearchParams();
        body.set("csrf", form.elements.csrf.value); body.set("endpoint", j.endpoint);
        body.set("p256dh", j.keys.p256dh); body.set("auth", j.keys.auth); body.set("label", deviceLabel());
        return fetch("/push/sync", { method: "POST", body: body, credentials: "same-origin" }).then(function (r) {
          if (!r.ok) return;
          try { localStorage.setItem("pushSyncAt", String(Date.now())); } catch (e) {}
          form.classList.add("is-on");
          status.textContent = T("Recebendo avisos de venda");
          btn.textContent = T("Ativado ✓");
          btn.disabled = true;
          btn.setAttribute("aria-label", T("Avisos ativados neste celular"));
          btn.classList.remove("btn-primary");
          btn.classList.add("btn-on");
        });
      }).catch(function () {});
    }
    btn.addEventListener("click", function () {
      btn.classList.add("is-loading");
      status.textContent = T("Pedindo permissão…");
      Notification.requestPermission().then(function (perm) {
        if (perm !== "granted") throw new Error(T("Você não permitiu as notificações. Libere nas configurações do aparelho e tente de novo."));
        return navigator.serviceWorker.register("/sw.js").then(function () { return navigator.serviceWorker.ready; });
      }).then(function (reg) {
        return reg.pushManager.getSubscription().then(function (sub) {
          return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(form.getAttribute("data-push-key")) });
        });
      }).then(function (sub) {
        var j = sub.toJSON();
        form.elements.endpoint.value = j.endpoint;
        form.elements.p256dh.value = j.keys.p256dh;
        form.elements.auth.value = j.keys.auth;
        form.elements.label.value = deviceLabel();
        form.submit();
      }).catch(function (err) {
        btn.classList.remove("is-loading");
        status.textContent = err && err.message && /permit|Libere|allow/.test(err.message) ? err.message : T("Não consegui ativar: ") + (err && err.message || T("erro"));
      });
    });
  }
  document.addEventListener("DOMContentLoaded", setupPush);

  // Keep notifications alive: when the app opens on a phone that already allowed them, send the current push
  // address to the server (Apple sometimes swaps it). Silent; at most once every 6 hours.
  function syncPush() {
    var tok = document.getElementById("csrf-token");
    if (!tok || !("serviceWorker" in navigator) || !("PushManager" in window) || !window.Notification || Notification.permission !== "granted") return;
    var last = 0;
    try { last = Number(localStorage.getItem("pushSyncAt") || 0); } catch (e) {}
    if (Date.now() - last < 20 * 60 * 1000) return;
    navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription().then(function (sub) {
        if (sub) return sub;
        // Notifications are allowed but the phone lost its sign-up (iOS does this): sign up again.
        return fetch("/push/key", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.text() : null; }).then(function (key) {
          return key ? reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key.trim()) }) : null;
        });
      });
    }).then(function (sub) {
      if (!sub) return;
      var j = sub.toJSON(), body = new URLSearchParams();
      body.set("csrf", tok.value); body.set("endpoint", j.endpoint); body.set("p256dh", j.keys.p256dh); body.set("auth", j.keys.auth);
      body.set("label", deviceLabel());
      return fetch("/push/sync", { method: "POST", body: body, credentials: "same-origin" }).then(function (r) {
        if (r.ok) { try { localStorage.setItem("pushSyncAt", String(Date.now())); } catch (e) {} }
      });
    }).catch(function () {});
  }
  document.addEventListener("DOMContentLoaded", syncPush);
  // Open the collapsed box a link points into (e.g. /tracking#google after connecting).
  document.addEventListener("DOMContentLoaded", function () {
    if (!location.hash) return;
    var el = document.getElementById(location.hash.slice(1));
    for (var d = el && el.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
    if (el) el.scrollIntoView();
  });

  // Notification text editor: live preview and variable chips.
  var lastTpl = null;
  function renderTpl(tpl, vars) {
    var out = tpl.replace(/\{(\w+)\}/g, function (m, k) { return k in vars ? String(vars[k]) : m; });
    return out.split(/\s*·\s*/).map(function (x) { return x.trim(); })
      .filter(function (x) { return x && !/^(pedido|clique)$/i.test(x); }).join(" · ").replace(/\s{2,}/g, " ").trim();
  }
  function refreshPreview(form) {
    var el = document.getElementById("tpl-sample");
    if (!el) return;
    var sample = JSON.parse(el.textContent);
    ["sale", "refund"].forEach(function (kind) {
      var vars = Object.assign({}, sample, kind === "refund" ? { emoji: "↩️", tipo: "Reembolso" } : {});
      var box = form.querySelector('[data-preview="' + kind + '"]');
      box.querySelector("[data-preview-title]").textContent = renderTpl(form.elements[kind + "_title"].value, vars) || "Gringa Ads";
      box.querySelector("[data-preview-body]").textContent = renderTpl(form.elements[kind + "_body"].value, vars);
    });
  }
  document.addEventListener("input", function (e) {
    if (e.target.matches("[data-tpl]")) { lastTpl = e.target; refreshPreview(e.target.form); }
  });
  document.addEventListener("focusin", function (e) { if (e.target.matches("[data-tpl]")) lastTpl = e.target; });
  document.addEventListener("click", function (e) {
    var chip = e.target.closest("[data-var]");
    if (!chip) return;
    var form = chip.closest("form");
    var inp = lastTpl && lastTpl.form === form ? lastTpl : form.querySelector("[data-tpl]");
    var v = chip.getAttribute("data-var");
    var at = inp.selectionStart == null ? inp.value.length : inp.selectionStart;
    inp.value = inp.value.slice(0, at) + v + inp.value.slice(inp.selectionEnd == null ? at : inp.selectionEnd);
    inp.focus();
    inp.setSelectionRange(at + v.length, at + v.length);
    lastTpl = inp;
    refreshPreview(form);
  });

  document.addEventListener("DOMContentLoaded", function () {
    var d = document.querySelector("dialog[data-open-on-load]");
    if (d && d.showModal) {
      d.showModal();
      var bad = d.querySelector("[aria-invalid=true]") || d.querySelector("input:not([type=hidden])");
      if (bad) bad.focus();
    }
    var row = document.querySelector("tr.is-new");
    if (row) {
      row.scrollIntoView({ block: "nearest" });
      var want = "1";
      try { want = sessionStorage.getItem("copyAfter") || "1"; sessionStorage.removeItem("copyAfter"); } catch (err) {}
      var btn = row.querySelector("[data-copy]");
      if (btn && want === "1") copy(btn.getAttribute("data-copy"), btn);
    }
    setTimeout(function () {
      document.querySelectorAll(".toast").forEach(function (t) { t.classList.add("is-hiding"); });
    }, 5000);
  });

  // Pull down from the top of the page to reload it (phone screens only).
  document.addEventListener("DOMContentLoaded", function () {
    var b = document.body;
    if (!b.hasAttribute("data-ptr") || !window.matchMedia("(pointer: coarse)").matches) return;
    document.documentElement.classList.add("ptr-on");
    var ind = document.createElement("div");
    ind.className = "ptr";
    ind.setAttribute("aria-hidden", "true");
    ind.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m6 13 6 6 6-6"/></svg>';
    b.appendChild(ind);
    var LIMIT = 80, startY = null, dist = 0, busy = false;
    function set(d) {
      dist = d;
      var y = Math.min(d, LIMIT * 1.4);
      ind.style.transform = "translate(-50%," + (y - 56) + "px) rotate(" + (d >= LIMIT ? 180 : Math.round(d / LIMIT * 150)) + "deg)";
      ind.style.opacity = String(Math.min(1, d / 40));
      ind.classList.toggle("is-ready", d >= LIMIT);
    }
    window.addEventListener("touchstart", function (e) {
      if (busy || e.touches.length !== 1 || window.scrollY > 0 || document.querySelector("dialog[open]")) { startY = null; return; }
      startY = e.touches[0].clientY;
      ind.classList.remove("is-back");
    }, { passive: true });
    window.addEventListener("touchmove", function (e) {
      if (startY === null) return;
      var d = (e.touches[0].clientY - startY) * 0.5;
      if (d <= 0 || window.scrollY > 0) { if (dist) set(0); return; }
      if (e.cancelable) e.preventDefault();
      set(d);
    }, { passive: false });
    window.addEventListener("touchend", function () {
      if (startY === null) return;
      startY = null;
      if (dist >= LIMIT) {
        busy = true;
        ind.classList.add("is-busy");
        ind.style.transform = "translate(-50%," + (LIMIT - 40) + "px)";
        location.reload();
      } else {
        ind.classList.add("is-back");
        set(0);
      }
    });
  });

  // Filter a list as you type (e.g. the blocked IPs window).
  document.addEventListener("input", function (e) {
    var id = e.target.getAttribute && e.target.getAttribute("data-filter-list");
    if (!id) return;
    var q = e.target.value.trim().toLowerCase();
    document.querySelectorAll("#" + id + " [data-filter-text]").forEach(function (el) {
      el.hidden = q !== "" && el.getAttribute("data-filter-text").toLowerCase().indexOf(q) < 0;
    });
  });

  // iPhone (app on the Home Screen): after the keyboard closes, iOS can leave the page's layout
  // shorter than the screen, and the bottom tab bar sticks halfway up. While typing the bar is
  // hidden; afterwards it is pushed back down to the real bottom of the screen.
  (function () {
    var vv = window.visualViewport;
    var bar = document.querySelector(".tabbar");
    if (!vv || !bar) return;
    var root = document.documentElement;
    var standalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
    var coarse = window.matchMedia("(pointer: coarse)").matches;
    function typing() {
      var a = document.activeElement;
      return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT" || a.isContentEditable)
        && !/^(checkbox|radio|button|submit|range|color|file|hidden)$/i.test(a.type || "");
    }
    function fix() {
      root.classList.toggle("kb-open", typing());
      // how far the visible screen reaches below the layout's bottom edge
      var gap = Math.round(vv.height + vv.offsetTop - window.innerHeight);
      // App on the Home Screen fills the whole screen; if iOS reports a shorter page (it does after the
      // keyboard or after coming back from another app), the bar would float mid-screen: measure against the screen.
      // The reference is the tallest page height this phone has shown in this orientation (remembered).
      if (standalone && coarse && !typing()) {
        var k = "gr-vh-" + (window.matchMedia("(orientation: landscape)").matches ? "l" : "p") + "-" + screen.width + "x" + screen.height;
        var best = 0;
        try { best = Number(localStorage.getItem(k)) || 0; } catch (e) { /* storage blocked */ }
        if (window.innerHeight > best) { best = window.innerHeight; try { localStorage.setItem(k, String(best)); } catch (e) { /* ignore */ } }
        gap = Math.max(gap, Math.round(best - window.innerHeight));
      }
      bar.style.setProperty("--tb-shift", (!typing() && gap > 40 && gap < 600 && Math.abs(vv.scale - 1) < 0.01 ? gap : 0) + "px");
    }
    vv.addEventListener("resize", fix);
    vv.addEventListener("scroll", fix);
    window.addEventListener("scroll", fix, { passive: true });
    window.addEventListener("pageshow", fix);
    document.addEventListener("focusin", fix);
    document.addEventListener("focusout", function () {
      setTimeout(function () { fix(); window.scrollTo(window.scrollX, window.scrollY); setTimeout(fix, 300); }, 60);
    });
    document.addEventListener("visibilitychange", function () { if (!document.hidden) { setTimeout(fix, 50); setTimeout(fix, 600); } });
    window.addEventListener("resize", fix);
    window.addEventListener("orientationchange", function () { setTimeout(fix, 300); });
    fix();
  })();

  // Buttons that take a while (e.g. the Claude summary) say so while the page works.
  document.addEventListener("submit", function (e) {
    var b = e.target.querySelector("button[data-busy]");
    if (!b) return;
    b.textContent = b.getAttribute("data-busy");
    b.setAttribute("aria-busy", "true");
    setTimeout(function () { b.disabled = true; }, 0);
  });
})();
