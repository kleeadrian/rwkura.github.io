(function () {
  "use strict";

  var root = document.querySelector("[data-shop-root]");
  if (!root) return;
  // A shop built as closed renders no cart or checkout, so there is nothing to wire up.
  if (!root.querySelector("[data-shop-cart], [data-shop-checkout]")) return;

  var STORAGE_KEY = "shr-cart-v1";
  var MIN_QTY = 1;
  var MAX_QTY = 10;
  // Apps Script cold starts plus sending two emails can take a while.
  var REQUEST_TIMEOUT_MS = 45000;
  // EMAIL_RE, CONTROL_RE and the name, email and phone limits below mirror validateOrder in
  // apps-script/Code.gs, so anything that passes here is accepted by the server.
  var EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
  var CONTROL_RE = /[\u0000-\u001f\u007f]/;

  var endpoint = (root.getAttribute("data-endpoint") || "").trim();
  var closesOn = (root.getAttribute("data-closes") || "").trim();
  var roundName = (root.getAttribute("data-round") || "").trim();

  var linesEl = root.querySelector("[data-shop-cart-lines]");
  var emptyEl = root.querySelector("[data-shop-cart-empty]");
  var totalEl = root.querySelector("[data-shop-cart-total]");
  var cartEl = root.querySelector("[data-shop-cart]");
  var form = root.querySelector("[data-shop-checkout]");
  var submitBtn = form ? form.querySelector("[data-shop-submit]") : null;
  var statusEl = form ? form.querySelector("[data-shop-status]") : null;

  var announcer = document.createElement("p");
  announcer.className = "screen-reader-text";
  announcer.setAttribute("aria-live", "polite");
  root.appendChild(announcer);

  function announce(message) {
    announcer.textContent = "";
    // A fresh text node after clearing makes screen readers repeat identical messages.
    window.setTimeout(function () {
      announcer.textContent = message;
    }, 50);
  }

  // ---------- Products ----------

  var products = {};
  var productOrder = [];
  Array.prototype.forEach.call(root.querySelectorAll("[data-shop-product]"), function (card) {
    var sku = card.getAttribute("data-sku");
    if (!sku || products[sku]) return;
    var price = parseFloat(card.getAttribute("data-price"));
    var sizeSelect = card.querySelector("[data-shop-size]");
    var sizes = sizeSelect
      ? Array.prototype.map.call(sizeSelect.options, function (o) { return o.value; })
      : [];
    products[sku] = {
      sku: sku,
      title: card.getAttribute("data-title") || sku,
      price: isFinite(price) ? price : 0,
      sizes: sizes,
      card: card
    };
    productOrder.push(sku);
  });

  function isKnown(sku, size) {
    var p = products[sku];
    return !!p && p.sizes.indexOf(size) !== -1;
  }

  // ---------- Helpers ----------

  function clampQty(value) {
    var n = parseInt(value, 10);
    if (!isFinite(n) || n < MIN_QTY) return MIN_QTY;
    if (n > MAX_QTY) return MAX_QTY;
    return n;
  }

  function formatMoney(amount) {
    var n = Number(amount) || 0;
    return "$" + (Math.round(n) === n ? String(n) : n.toFixed(2));
  }

  function lineLabel(line) {
    var p = products[line.sku];
    if (p && p.sizes.length === 1) return p.title;
    return (p ? p.title : line.sku) + ", size " + line.size;
  }

  function sydneyToday() {
    var now = new Date();
    try {
      var parts = {};
      new Intl.DateTimeFormat("en-AU", {
        timeZone: "Australia/Sydney",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).formatToParts(now).forEach(function (p) { parts[p.type] = p.value; });
      if (parts.year && parts.month && parts.day) {
        return parts.year + "-" + parts.month + "-" + parts.day;
      }
    } catch (e) { /* fall through to the device's local date */ }
    var m = String(now.getMonth() + 1);
    var d = String(now.getDate());
    return now.getFullYear() + "-" + (m.length < 2 ? "0" + m : m) + "-" + (d.length < 2 ? "0" + d : d);
  }

  function isClosed() {
    if (root.getAttribute("data-open") === "false") return true;
    // The close date is the last day orders are accepted.
    if (/^\d{4}-\d{2}-\d{2}$/.test(closesOn) && sydneyToday() > closesOn) return true;
    return false;
  }

  // ---------- Storage ----------

  var storage = null;
  try {
    var probe = "__shr_probe__";
    window.localStorage.setItem(probe, probe);
    window.localStorage.removeItem(probe);
    storage = window.localStorage;
  } catch (e) {
    storage = null;
  }

  function normalise(raw) {
    var out = [];
    if (!Array.isArray(raw)) return out;
    raw.forEach(function (item) {
      if (!item || typeof item !== "object") return;
      var sku = String(item.sku);
      var size = String(item.size);
      if (!isKnown(sku, size)) return;
      var qty = clampQty(item.qty);
      var existing = find(out, sku, size);
      if (existing) {
        existing.qty = Math.min(MAX_QTY, existing.qty + qty);
      } else {
        out.push({ sku: sku, size: size, qty: qty });
      }
    });
    return out;
  }

  function load() {
    if (!storage) return [];
    try {
      return normalise(JSON.parse(storage.getItem(STORAGE_KEY) || "[]"));
    } catch (e) {
      return [];
    }
  }

  function save() {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(cart));
    } catch (e) { /* quota or private mode: the in-memory cart still works */ }
  }

  function find(list, sku, size) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].sku === sku && list[i].size === size) return list[i];
    }
    return null;
  }

  var cart = load();
  save();

  // ---------- Cart rendering ----------

  function cartTotal() {
    return cart.reduce(function (sum, line) {
      var p = products[line.sku];
      return sum + (p ? p.price * line.qty : 0);
    }, 0);
  }

  function updateSummary() {
    if (emptyEl) emptyEl.hidden = cart.length > 0;
    if (totalEl) totalEl.textContent = formatMoney(cartTotal());
  }

  function renderLine(line, index) {
    var p = products[line.sku];
    var label = lineLabel(line);

    var row = document.createElement("div");
    row.className = "shr-cart__line";
    row.setAttribute("data-index", String(index));

    var name = document.createElement("span");
    name.className = "shr-cart__line-name";
    name.textContent = p.title + " (" + line.size + ")";

    var qty = document.createElement("input");
    qty.className = "shr-cart__line-qty";
    qty.type = "number";
    qty.min = String(MIN_QTY);
    qty.max = String(MAX_QTY);
    qty.step = "1";
    qty.value = String(line.qty);
    qty.setAttribute("inputmode", "numeric");
    qty.setAttribute("aria-label", "Quantity, " + label);

    var price = document.createElement("span");
    price.className = "shr-cart__line-price";
    price.textContent = formatMoney(p.price * line.qty);

    var remove = document.createElement("button");
    remove.type = "button";
    remove.className = "shr-cart__remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", "Remove " + label);

    qty.addEventListener("change", function () {
      var next = clampQty(qty.value);
      qty.value = String(next);
      var changed = next !== line.qty;
      line.qty = next;
      price.textContent = formatMoney(p.price * next);
      save();
      updateSummary();
      clearCartError();
      if (changed) {
        announce(label + ": quantity " + next + ". Total " + formatMoney(cartTotal()) + ".");
      }
    });

    remove.addEventListener("click", function () {
      var i = cart.indexOf(line);
      if (i === -1) return;
      cart.splice(i, 1);
      save();
      render();
      announce("Removed " + label + ". Total " + formatMoney(cartTotal()) + ".");
      var buttons = linesEl ? linesEl.querySelectorAll(".shr-cart__remove") : [];
      var target = buttons[Math.min(i, buttons.length - 1)];
      if (target) {
        target.focus();
      } else {
        focusCartHeading();
      }
    });

    row.appendChild(name);
    row.appendChild(qty);
    row.appendChild(price);
    row.appendChild(remove);
    return row;
  }

  function render() {
    if (linesEl) {
      while (linesEl.firstChild) linesEl.removeChild(linesEl.firstChild);
      cart.forEach(function (line, i) {
        linesEl.appendChild(renderLine(line, i));
      });
    }
    updateSummary();
  }

  function focusCartHeading() {
    var heading = null;
    if (cartEl) {
      var id = cartEl.getAttribute("aria-labelledby");
      heading = (id && document.getElementById(id)) || cartEl.querySelector("h2, h3");
    }
    var target = heading || cartEl;
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus();
  }

  // ---------- Add to cart ----------

  function addToCart(sku, size, qty) {
    var existing = find(cart, sku, size);
    var capped = false;
    if (existing) {
      var wanted = existing.qty + qty;
      existing.qty = Math.min(MAX_QTY, wanted);
      capped = wanted > MAX_QTY;
    } else {
      cart.push({ sku: sku, size: size, qty: qty });
    }
    save();
    render();
    return { line: existing || cart[cart.length - 1], capped: capped };
  }

  productOrder.forEach(function (sku) {
    var p = products[sku];
    var btn = p.card.querySelector("[data-shop-add]");
    if (!btn) return;
    var sizeSelect = p.card.querySelector("[data-shop-size]");
    var qtyInput = p.card.querySelector("[data-shop-qty]");
    var originalText = btn.textContent;
    var resetTimer = null;

    btn.addEventListener("click", function () {
      if (isClosed()) {
        applyClosed();
        return;
      }
      var size = sizeSelect ? sizeSelect.value : "";
      if (!isKnown(sku, size)) return;
      var qty = clampQty(qtyInput ? qtyInput.value : 1);
      if (qtyInput) qtyInput.value = String(qty);
      var result = addToCart(sku, size, qty);
      clearCartError();

      var message = "Added " + qty + " \u00d7 " + p.title + " (" + size + ") to your order.";
      if (result.capped) {
        message += " The limit is " + MAX_QTY + " per size, so you now have " + MAX_QTY + ".";
      }
      message += " Total " + formatMoney(cartTotal()) + ".";
      announce(message);

      btn.textContent = result.capped ? "Max " + MAX_QTY + " in cart" : "Added";
      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(function () { btn.textContent = originalText; }, 1800);
    });
  });

  // ---------- Closed state ----------

  function formatDate(ymd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
    try {
      return new Date(ymd + "T00:00:00Z").toLocaleDateString("en-AU", {
        weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC"
      });
    } catch (e) {
      return ymd;
    }
  }

  // The page is static, so a build from before the close date can still be live after it.
  function applyClosed() {
    if (form) form.hidden = true;
    if (cartEl) cartEl.hidden = true;
    Array.prototype.forEach.call(root.querySelectorAll("[data-shop-add]"), function (b) {
      b.disabled = true;
    });
    Array.prototype.forEach.call(root.querySelectorAll(".shr-shop__round"), function (el) {
      el.hidden = true;
    });
    if (!root.querySelector(".shr-shop__closed")) {
      var note = document.createElement("div");
      note.className = "shr-shop__closed";
      var title = document.createElement("p");
      title.className = "shr-shop__closed-title";
      title.textContent = (roundName ? roundName + " pre-orders" : "Pre-orders") + " are closed";
      var body = document.createElement("p");
      body.textContent = closesOn
        ? "Orders closed on " + formatDate(closesOn) + ". We\u2019re not taking orders right now."
        : "We\u2019re not taking orders right now.";
      note.appendChild(title);
      note.appendChild(body);
      root.insertBefore(note, root.firstChild);
    }
  }

  // ---------- Checkout ----------

  function field(name) {
    return form ? form.querySelector('[name="' + name + '"]') : null;
  }

  function errorElFor(control) {
    if (!control) return null;
    if (control.type === "radio") {
      var fieldset = control.closest ? control.closest("fieldset") : null;
      var candidates = [fieldset && fieldset.id, control.name, control.id];
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i] && document.getElementById(candidates[i] + "-error");
        if (el) return el;
      }
      return null;
    }
    return control.id ? document.getElementById(control.id + "-error") : null;
  }

  function setDescribedBy(el, id, on) {
    var tokens = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    var i = tokens.indexOf(id);
    if (on && i === -1) tokens.push(id);
    if (!on && i !== -1) tokens.splice(i, 1);
    if (tokens.length) {
      el.setAttribute("aria-describedby", tokens.join(" "));
    } else {
      el.removeAttribute("aria-describedby");
    }
  }

  function markField(controls, message) {
    var errEl = errorElFor(controls[0]);
    if (errEl) errEl.textContent = message || "";
    controls.forEach(function (c) {
      if (message) {
        c.setAttribute("aria-invalid", "true");
      } else {
        c.removeAttribute("aria-invalid");
      }
      if (errEl && errEl.id) setDescribedBy(c, errEl.id, !!message);
    });
  }

  function radios() {
    return form ? Array.prototype.slice.call(form.querySelectorAll('input[type="radio"][name="payMethod"]')) : [];
  }

  function checkedPayMethod() {
    var r = radios().filter(function (x) { return x.checked; })[0];
    return r ? r.value : "";
  }

  var validators = [
    {
      controls: function () { return [field("name")]; },
      check: function () {
        // The server collapses whitespace before checking, so tabs and newlines are allowed.
        var v = field("name").value.replace(/\s+/g, " ").trim();
        if (!v) return "Please enter your name.";
        if (v.length > 100) return "Please shorten your name to 100 characters or fewer.";
        if (CONTROL_RE.test(v)) return "Please remove any unusual characters from your name.";
        return "";
      }
    },
    {
      controls: function () { return [field("email")]; },
      check: function () {
        var v = field("email").value.trim();
        if (!v) return "Please enter your email address.";
        if (v.length > 254) return "Please enter an email address of 254 characters or fewer.";
        if (!EMAIL_RE.test(v)) return "Please enter a valid email address, like name@example.com.";
        return "";
      }
    },
    {
      controls: function () { return [field("phone")]; },
      check: function () {
        var v = field("phone").value.trim();
        if (!v) return "Please enter your phone number.";
        var digits = v.replace(/\D/g, "").length;
        if (v.length > 30 || !/^[0-9+()\s.-]+$/.test(v) || digits < 8 || digits > 15) {
          return "Please enter a valid phone number (8 to 15 digits).";
        }
        return "";
      }
    },
    {
      controls: radios,
      check: function () {
        return checkedPayMethod() ? "" : "Please choose how you will pay.";
      }
    }
  ];

  function runValidator(v) {
    var controls = v.controls().filter(Boolean);
    if (!controls.length) return null;
    var message = v.check();
    markField(controls, message);
    return message ? controls[0] : null;
  }

  function setStatus(state, message) {
    if (!statusEl) return;
    if (state) {
      statusEl.setAttribute("data-state", state);
    } else {
      statusEl.removeAttribute("data-state");
    }
    statusEl.textContent = message || "";
  }

  var fieldErrorShown = false;
  function clearFieldErrorIfFixed() {
    if (fieldErrorShown && form && !form.querySelector('[aria-invalid="true"]')) {
      fieldErrorShown = false;
      setStatus("", "");
    }
  }

  var cartErrorShown = false;
  function clearCartError() {
    if (cartErrorShown && cart.length) {
      cartErrorShown = false;
      setStatus("", "");
    }
  }

  function validate() {
    var firstInvalid = null;
    validators.forEach(function (v) {
      var bad = runValidator(v);
      if (bad && !firstInvalid) firstInvalid = bad;
    });
    if (firstInvalid) {
      fieldErrorShown = true;
      cartErrorShown = false;
      setStatus("error", "Please fix the highlighted fields.");
      firstInvalid.focus();
      return false;
    }
    fieldErrorShown = false;
    if (!cart.length) {
      cartErrorShown = true;
      setStatus("error", "Your cart is empty. Add at least one item before ordering.");
      focusCartHeading();
      return false;
    }
    return true;
  }

  var sending = false;

  function setSending(on) {
    sending = on;
    if (!submitBtn) return;
    if (on) {
      submitBtn.setAttribute("data-label", submitBtn.textContent);
      submitBtn.textContent = "Sending\u2026";
      submitBtn.disabled = true;
    } else {
      submitBtn.textContent = submitBtn.getAttribute("data-label") || submitBtn.textContent;
      submitBtn.removeAttribute("data-label");
      submitBtn.disabled = false;
    }
    if (form) form.setAttribute("aria-busy", on ? "true" : "false");
  }

  function focusStatus() {
    if (!statusEl) return;
    if (!statusEl.hasAttribute("tabindex")) statusEl.setAttribute("tabindex", "-1");
    statusEl.focus();
  }

  function postOrder(body) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS) : null;
    return fetch(endpoint, {
      method: "POST",
      // A CORS "simple" content type, so the browser skips the preflight Apps Script can't answer.
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: body,
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { data = null; }
        return { status: res.status, ok: res.ok, data: data };
      });
    }).then(function (result) {
      if (timer) window.clearTimeout(timer);
      return result;
    }, function (err) {
      if (timer) window.clearTimeout(timer);
      throw err;
    });
  }

  function onSuccess(data) {
    cart = [];
    save();
    render();
    if (form) form.reset();
    validators.forEach(function (v) {
      var controls = v.controls().filter(Boolean);
      if (controls.length) markField(controls, "");
    });
    var message = "Order " + data.orderId + " received, check your email.";
    if (typeof data.total === "number" && isFinite(data.total)) {
      message += " Total: " + formatMoney(data.total) + ".";
    }
    setStatus("success", message);
    focusStatus();
  }

  function onError(message) {
    setStatus("error", message);
    focusStatus();
  }

  if (form) {
    validators.forEach(function (v) {
      v.controls().filter(Boolean).forEach(function (c) {
        var evt = c.type === "radio" ? "change" : "input";
        c.addEventListener(evt, function () {
          // Only re-check fields already flagged, so errors don't appear while typing.
          var flagged = v.controls().some(function (x) { return x && x.getAttribute("aria-invalid") === "true"; });
          if (flagged) {
            runValidator(v);
            clearFieldErrorIfFixed();
          }
        });
      });
    });

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (sending) return;

      if (isClosed()) {
        applyClosed();
        return;
      }
      if (!validate()) return;
      if (!endpoint) {
        onError("Online ordering isn't available right now. Please contact the club to place your order.");
        return;
      }

      var website = field("website");
      var body = JSON.stringify({
        name: field("name").value.trim(),
        email: field("email").value.trim(),
        phone: field("phone").value.trim(),
        payMethod: checkedPayMethod(),
        items: cart.map(function (line) {
          return { sku: line.sku, size: line.size, qty: line.qty };
        }),
        website: website ? website.value : ""
      });

      setSending(true);
      setStatus("sending", "Sending your order\u2026");

      postOrder(body).then(function (result) {
        var data = result.data;
        if (data && data.ok === true && data.orderId) {
          onSuccess(data);
        } else if (data && data.ok === false && data.error) {
          onError(String(data.error));
        } else if (result.ok) {
          onError("We got an unexpected reply from the order system. If you received an order email, your order went through. Otherwise, please try again; your cart has been kept.");
        } else {
          onError("Something went wrong placing your order (error " + result.status + "). Your cart has been kept, please try again.");
        }
      }, function (err) {
        var timedOut = err && err.name === "AbortError";
        onError(
          (timedOut
            ? "The order system took too long to respond."
            : "We couldn't reach the order system. Check your connection and try again.") +
          " If you already received an order email, your order went through, so please don't order twice."
        );
      }).then(function () {
        setSending(false);
      });
    });
  }

  window.addEventListener("storage", function (event) {
    if (event.key !== STORAGE_KEY) return;
    cart = load();
    render();
  });

  render();
  if (isClosed()) applyClosed();
})();
