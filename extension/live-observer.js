/*
 * HarnessStation Live — the half of Live mode that runs inside the page.
 *
 * Instead of photographing the page after every step, this watches it: a
 * MutationObserver plus focus, input and scroll listeners mark the page dirty,
 * and drain() hands back a fresh element list only when something actually
 * changed and the page has gone quiet for a moment. Actions address elements by
 * ref ("e12"), not by pixel, so there is nothing to locate in a picture.
 *
 * One file, three homes, so it must stay self-contained (no imports, nothing on
 * the page but window.__hsLive):
 *   - the extension injects it with chrome.scripting.executeScript({ files })
 *   - the in-app browser receives it as text through inapp_eval
 *   - the practice page runs it inside its iframe
 * The app imports this file with ?raw, so there is exactly one copy.
 *
 * Every API method is synchronous and returns plain JSON: inapp_eval
 * stringifies the return value immediately, so a Promise would arrive as {}.
 */
(function (win) {
  "use strict";
  var VERSION = 1;
  if (win.__hsLive && win.__hsLive.v === VERSION) return;

  var doc = win.document;
  var MAX_NODES = 250;
  var MAX_OFFSCREEN = 80;
  var NAME_MAX = 80;
  var VALUE_MAX = 200;
  var QUIET_MS = 100;
  var MAX_DIRTY_MS = 1000;
  var now = function () {
    return Date.now();
  };

  // ------------------------------------------------------------------ refs
  // A WeakMap, not a data- attribute: writing attributes would trip our own
  // MutationObserver forever, and would show up to the page's scripts.
  var refOf = new WeakMap();
  var byRef = new Map();
  var seq = Number(win.__hsLiveBase) || 0;
  var sameTabLinks = !!win.__hsLiveSameTab;

  function refFor(el) {
    var r = refOf.get(el);
    if (r) return r;
    r = "e" + ++seq;
    refOf.set(el, r);
    byRef.set(r, new WeakRef(el));
    return r;
  }

  function lookup(ref) {
    var w = byRef.get(String(ref || ""));
    var el = w && w.deref();
    return el && el.isConnected ? el : null;
  }

  function prune() {
    if (byRef.size < 2000) return;
    byRef.forEach(function (w, r) {
      var el = w.deref();
      if (!el || !el.isConnected) byRef.delete(r);
    });
  }

  // ------------------------------------------------------------------ reading

  function clean(s, max) {
    s = String(s == null ? "" : s)
      .replace(/\s+/g, " ")
      .trim();
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  }

  function textOf(el) {
    return clean(el.innerText != null ? el.innerText : el.textContent, 400);
  }

  /**
   * A label's own words. Its innerText would include a select's every option
   * when the select sits inside the label ("Sort by Relevance Price Name").
   */
  function labelText(lab) {
    var out = [];
    var tw = doc.createTreeWalker(lab, 4 /* SHOW_TEXT */);
    var t;
    while ((t = tw.nextNode())) {
      var p = t.parentElement;
      if (p && p.closest("select,option,textarea,button,script,style,datalist")) continue;
      out.push(t.nodeValue);
    }
    return clean(out.join(" "), 400);
  }

  var INTERACTIVE = {
    button: 1, link: 1, checkbox: 1, radio: 1, switch: 1, tab: 1, menuitem: 1,
    menuitemcheckbox: 1, menuitemradio: 1, option: 1, combobox: 1, textbox: 1,
    searchbox: 1, slider: 1, spinbutton: 1, treeitem: 1, listbox: 1,
  };
  var CONTEXT = { heading: 1, dialog: 1, alertdialog: 1, alert: 1, status: 1 };

  function roleOf(el) {
    var tag = el.tagName;
    var explicit = (el.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (explicit && (INTERACTIVE[explicit] || CONTEXT[explicit])) {
      if (explicit === "menuitemcheckbox" || explicit === "menuitemradio") return "menuitem";
      if (explicit === "alertdialog") return "dialog";
      return explicit;
    }
    switch (tag) {
      case "A":
        return el.hasAttribute("href") ? "link" : null;
      case "BUTTON":
        return "button";
      case "INPUT": {
        var t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "hidden") return null;
        if (t === "checkbox" || t === "radio") return t;
        if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
        if (t === "range") return "slider";
        if (t === "number") return "spinbutton";
        if (t === "file") return "file";
        if (t === "search") return "searchbox";
        return "textbox";
      }
      case "TEXTAREA":
        return "textbox";
      case "SELECT":
        return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "SUMMARY":
        return "button";
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return "heading";
      case "DIALOG":
        return el.open ? "dialog" : null;
    }
    if (tag === "OUTPUT") return "status";
    var live = el.getAttribute("aria-live");
    if (live && live !== "off") return "status";
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "textbox";
    if (el.hasAttribute("tabindex") && el.tabIndex >= 0 && !explicit) return "clickable";
    if (el.hasAttribute("onclick")) return "clickable";
    return null;
  }

  function isField(el) {
    return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
  }

  function isPassword(el) {
    return el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "password";
  }

  /** Card numbers and one-time codes: shown as filled, never read out. */
  function isSensitive(el) {
    var ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return /cc-number|cc-csc|cc-exp|one-time-code/.test(ac);
  }

  function nameOf(el, role) {
    var n = el.getAttribute("aria-label") || "";
    if (!n) {
      var ids = el.getAttribute("aria-labelledby");
      if (ids) {
        n = ids
          .split(/\s+/)
          .map(function (id) {
            var t = el.ownerDocument.getElementById(id);
            return t ? textOf(t) : "";
          })
          .join(" ");
      }
    }
    if (!n && isField(el)) {
      if (el.labels && el.labels.length) n = labelText(el.labels[0]);
      if (!n) n = el.getAttribute("placeholder") || "";
      if (!n && el.tagName === "INPUT") {
        var t = (el.getAttribute("type") || "").toLowerCase();
        if (t === "submit" || t === "button" || t === "reset") n = el.value || t;
        if (t === "image") n = el.getAttribute("alt") || "";
      }
    }
    if (!n && role === "dialog") {
      var h = el.querySelector("h1,h2,h3,h4,[role=heading]");
      if (h) n = textOf(h);
    }
    if (!n && role !== "textbox" && role !== "searchbox" && role !== "combobox" && role !== "dialog" && role !== "listbox") {
      n = textOf(el);
    }
    if (!n) n = el.getAttribute("title") || el.getAttribute("data-tooltip") || "";
    if (!n) {
      var img = el.querySelector && el.querySelector("img[alt]");
      if (img) n = img.getAttribute("alt") || "";
    }
    if (!n) {
      var svgTitle = el.querySelector && el.querySelector("svg title");
      if (svgTitle) n = svgTitle.textContent || "";
    }
    if (!n) n = el.getAttribute("name") || "";
    return clean(n, NAME_MAX);
  }

  function valueOf(el, role) {
    if (isPassword(el)) return undefined;
    var v;
    if (el.tagName === "INPUT") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (/^(checkbox|radio|submit|button|reset|image|file)$/.test(t)) return undefined;
      v = el.value;
    } else if (el.tagName === "TEXTAREA") {
      v = el.value;
    } else if (el.tagName === "SELECT") {
      v = Array.prototype.filter
        .call(el.options, function (o) {
          return o.selected;
        })
        .map(function (o) {
          return clean(o.text, 60);
        })
        .join(", ");
    } else if (role === "textbox" && el.isContentEditable) {
      v = textOf(el);
    } else if (role === "slider" || role === "spinbutton") {
      v = el.getAttribute("aria-valuetext") || el.getAttribute("aria-valuenow") || "";
    } else {
      return undefined;
    }
    if (v && isSensitive(el)) return "(filled, hidden)";
    return clean(v, VALUE_MAX);
  }

  function deepActive() {
    var a = doc.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function statesOf(el, role, offscreen, active) {
    var s = [];
    if (el === active) s.push("focused");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") s.push("disabled");
    if (role === "checkbox" || role === "radio" || role === "switch" || el.hasAttribute("aria-checked")) {
      if (el.tagName === "INPUT") s.push(el.indeterminate ? "mixed" : el.checked ? "checked" : "unchecked");
      else {
        var c = el.getAttribute("aria-checked");
        s.push(c === "true" ? "checked" : c === "mixed" ? "mixed" : "unchecked");
      }
    }
    if (el.getAttribute("aria-pressed") === "true") s.push("pressed");
    var ex = el.getAttribute("aria-expanded");
    if (ex === "true") s.push("expanded");
    else if (ex === "false") s.push("collapsed");
    else if (el.tagName === "SUMMARY" && el.parentElement && el.parentElement.tagName === "DETAILS") {
      s.push(el.parentElement.open ? "expanded" : "collapsed");
    }
    if (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && el.selected)) s.push("selected");
    if (el.required || el.getAttribute("aria-required") === "true") s.push("required");
    var invalid = el.getAttribute("aria-invalid") === "true";
    if (!invalid) {
      try {
        invalid = el.matches(":user-invalid");
      } catch (_) {
        /* older engines */
      }
    }
    if (invalid) s.push("invalid");
    if (el.readOnly) s.push("readonly");
    if (isPassword(el)) s.push("password");
    if (isSensitive(el)) s.push("sensitive");
    if (offscreen) s.push("offscreen");
    return s;
  }

  function visible(el) {
    if (el.checkVisibility) {
      if (!el.checkVisibility({ checkVisibilityCSS: true })) return false;
    } else {
      var cs = win.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    }
    var r = el.getBoundingClientRect();
    return r.width >= 1 || r.height >= 1;
  }

  function isOffscreen(el) {
    var r = el.getBoundingClientRect();
    return r.bottom < 0 || r.right < 0 || r.top > win.innerHeight || r.left > win.innerWidth;
  }

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, svg: 1, SVG: 1, "HS-LIVE-OVERLAY": 1 };

  function collect() {
    var found = [];
    var walkRoot = function (root) {
      var tw = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */, {
        acceptNode: function (n) {
          if (SKIP_TAGS[n.tagName]) return 2; // FILTER_REJECT: skip the subtree
          if (n.hidden || n.inert || n.getAttribute("aria-hidden") === "true") return 2;
          return 1;
        },
      });
      var n;
      while ((n = tw.nextNode())) {
        var role = roleOf(n);
        if (role) found.push([n, role]);
        if (n.shadowRoot) walkRoot(n.shadowRoot);
      }
    };
    // While a modal dialog is open, nothing behind it can be used, so list only
    // the dialog — the same thing a screen reader does.
    var modal = findModal();
    if (modal) {
      var mr = roleOf(modal) || "dialog";
      found.push([modal, mr]);
      walkRoot(modal);
    } else if (doc.body) {
      walkRoot(doc.body);
    }
    return found;
  }

  function findModal() {
    var m = null;
    try {
      m = doc.querySelector("dialog:modal");
    } catch (_) {
      /* :modal is Chrome 105+ */
    }
    if (m) return m;
    var cands = doc.querySelectorAll("[aria-modal=true]");
    for (var i = cands.length - 1; i >= 0; i--) {
      if (visible(cands[i])) return cands[i];
    }
    return null;
  }

  // role|name and when it was last listed, for each ref, so an element that a
  // framework re-renders can keep its ref (see adoptRefs). Remembered for a
  // few seconds, because a list is often emptied, shows "Loading…", and only
  // then refills.
  var seenKeys = new Map();
  var REMEMBER_MS = 8000;

  /**
   * Frameworks often throw a list away and render a new one with the same
   * items. Without this, every item would get a new ref and a search that
   * narrowed twelve results to four would read as twelve gone and four new.
   * A new element takes over a vanished element's ref only when its role and
   * name match exactly one vanished element and no other new element — so
   * "Add to basket" ×12 never trades refs, and a ref never silently moves to
   * something the model hasn't seen.
   */
  function adoptRefs(entries) {
    var gone = new Map();
    var t = now();
    seenKeys.forEach(function (seen, ref) {
      if (t - seen.at > REMEMBER_MS) {
        seenKeys.delete(ref);
        return;
      }
      if (lookup(ref)) return;
      gone.set(seen.key, gone.has(seen.key) ? null : ref);
    });
    if (!gone.size) return;
    var fresh = new Map();
    for (var i = 0; i < entries.length; i++) {
      if (refOf.has(entries[i].el)) continue;
      var k = entries[i].role + "|" + entries[i].name;
      fresh.set(k, fresh.has(k) ? null : entries[i].el);
    }
    fresh.forEach(function (el, key) {
      var ref = gone.get(key);
      if (!el || !ref) return;
      refOf.set(el, ref);
      byRef.set(ref, new WeakRef(el));
    });
  }

  var BUSY_TEXT = /\b(loading|searching|please wait|saving|sending|uploading|processing)\b|…$|\.\.\.$/i;

  /** Is the page visibly still working? The session waits longer while it is. */
  function isBusy(nodes) {
    var busy = doc.querySelectorAll("[aria-busy=true],[role=progressbar],progress");
    for (var i = 0; i < busy.length; i++) if (visible(busy[i])) return true;
    for (var j = 0; j < nodes.length; j++) {
      var n = nodes[j];
      if ((n.role === "status" || n.role === "alert") && BUSY_TEXT.test(n.name)) return true;
    }
    return false;
  }

  function snapshot() {
    var active = deepActive();
    var entries = [];
    var offscreenCount = 0;
    var truncated = false;
    var all = collect();
    for (var i = 0; i < all.length; i++) {
      var el = all[i][0];
      var role = all[i][1];
      if (!visible(el)) continue;
      var off = isOffscreen(el);
      var name = nameOf(el, role);
      // An unnamed thing is only worth listing if it can be acted on and seen.
      if (!name && (CONTEXT[role] || role === "clickable" || off)) continue;
      if (off) {
        if (offscreenCount >= MAX_OFFSCREEN) {
          truncated = true;
          continue;
        }
        offscreenCount++;
      }
      if (entries.length >= MAX_NODES) {
        truncated = true;
        break;
      }
      entries.push({ el: el, role: role, name: name, off: off });
    }
    adoptRefs(entries);
    var nodes = [];
    var at = now();
    for (var j = 0; j < entries.length; j++) {
      var e = entries[j];
      var node = { ref: refFor(e.el), role: e.role, name: e.name };
      var v = valueOf(e.el, e.role);
      if (v !== undefined && v !== "") node.value = v;
      var st = statesOf(e.el, e.role, e.off, active);
      if (st.length) node.states = st;
      if (e.role === "heading") {
        var lv = Number(e.el.getAttribute("aria-level")) || Number((/^H(\d)$/.exec(e.el.tagName) || [])[1]);
        if (lv) node.level = lv;
      }
      seenKeys.set(node.ref, { key: e.role + "|" + e.name, at: at });
      nodes.push(node);
    }
    prune();
    var snap = { title: clean(doc.title, 120), url: String(win.location.href), nodes: nodes };
    if (truncated) snap.truncated = true;
    if (isBusy(nodes)) snap.busy = true;
    return snap;
  }

  // ------------------------------------------------------------------ watching

  var dirty = true;
  var dirtySince = 0; // so the first drain after install reports at once
  var lastChange = now();
  var lastJson = "";
  var lastUrl = String(win.location.href);
  var signals = [];
  var lastEsc = 0;
  var lastUserSignal = 0;
  var host = null; // the highlight overlay, which our own observer must ignore

  function markDirty() {
    var t = now();
    if (!dirty) dirtySince = t;
    dirty = true;
    lastChange = t;
  }

  var mo = new win.MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (host && (r.target === host || indexOfNode(r.addedNodes, host) || indexOfNode(r.removedNodes, host))) continue;
      markDirty();
      return;
    }
  });
  function indexOfNode(list, node) {
    for (var i = 0; i < list.length; i++) if (list[i] === node) return true;
    return false;
  }
  mo.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });

  var opts = { capture: true, passive: true };
  ["input", "change", "focusin", "focusout", "scroll", "toggle", "transitionend"].forEach(function (t) {
    doc.addEventListener(t, markDirty, opts);
  });
  win.addEventListener("resize", markDirty, opts);

  function userInput(kind) {
    var t = now();
    if (t - lastUserSignal < 400) return;
    lastUserSignal = t;
    signals.push({ type: "user-input", kind: kind });
  }

  // isTrusted separates the person from us: everything act() dispatches is a
  // script event, so a trusted pointerdown or keydown can only be a human.
  doc.addEventListener(
    "pointerdown",
    function (e) {
      if (e.isTrusted) userInput("pointer");
    },
    opts,
  );
  doc.addEventListener(
    "keydown",
    function (e) {
      if (!e.isTrusted) return;
      if (e.key === "Escape") {
        var t = now();
        if (t - lastEsc < 700) {
          lastEsc = 0;
          signals.push({ type: "stop", reason: "Escape pressed twice" });
          return;
        }
        lastEsc = t;
      }
      userInput("keyboard");
    },
    opts,
  );

  function drain() {
    var href = String(win.location.href);
    if (href !== lastUrl) {
      lastUrl = href;
      markDirty();
      dirtySince = 0; // a navigation is worth reporting without waiting
    }
    var out = { signals: signals.splice(0) };
    var t = now();
    if (dirty && (t - lastChange >= QUIET_MS || t - dirtySince >= MAX_DIRTY_MS)) {
      dirty = false;
      var snap = snapshot();
      var json = JSON.stringify(snap);
      if (json !== lastJson) {
        lastJson = json;
        out.snapshot = snap;
      }
    }
    return out;
  }

  function fullSnapshot() {
    var snap = snapshot();
    lastJson = JSON.stringify(snap);
    dirty = false;
    return snap;
  }

  // ------------------------------------------------------------------ acting

  function ok(note) {
    markDirty();
    return note ? { ok: true, note: note } : { ok: true };
  }
  function fail(error) {
    return { ok: false, error: error };
  }

  function need(ref) {
    var el = lookup(ref);
    if (!el) throw new Error("There's no " + ref + " on the page any more. Use a ref from the latest screen.");
    return el;
  }

  function reveal(el) {
    if (isOffscreen(el)) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }

  function isDisabled(el) {
    return !!el.disabled || el.getAttribute("aria-disabled") === "true";
  }

  function mouse(el, type, x, y) {
    var Ctor = type.indexOf("pointer") === 0 && win.PointerEvent ? win.PointerEvent : win.MouseEvent;
    el.dispatchEvent(
      new Ctor(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: win, button: 0, pointerType: "mouse", isPrimary: true }),
    );
  }

  function clickEl(el) {
    reveal(el);
    var link = el.closest && el.closest("a[href]");
    if (sameTabLinks && link && (link.getAttribute("target") || "").toLowerCase() === "_blank") {
      // The in-app browser has one tab; a new window would open where nobody,
      // human or model, can see it.
      var href = link.href;
      if (/^https?:/i.test(href)) {
        win.location.href = href;
        return ok("The link wanted a new tab, so it opened here instead.");
      }
    }
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    mouse(el, "pointerover", x, y);
    mouse(el, "pointerdown", x, y);
    mouse(el, "mousedown", x, y);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    mouse(el, "pointerup", x, y);
    mouse(el, "mouseup", x, y);
    el.click();
    return ok();
  }

  function setNativeValue(el, value) {
    var proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    // Through the prototype's setter, so React and friends see a real change
    // rather than one their own value tracker swallows.
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
  }

  function key(el, type, k, mods) {
    var ev = new win.KeyboardEvent(type, {
      key: k,
      code: codeFor(k),
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: !!mods.ctrl,
      shiftKey: !!mods.shift,
      altKey: !!mods.alt,
      metaKey: !!mods.meta,
    });
    return el.dispatchEvent(ev);
  }

  function codeFor(k) {
    if (k.length === 1) return /[a-z]/i.test(k) ? "Key" + k.toUpperCase() : /\d/.test(k) ? "Digit" + k : k === " " ? "Space" : "";
    return k;
  }

  var KEY_NAMES = {
    enter: "Enter", return: "Enter", esc: "Escape", escape: "Escape", tab: "Tab", space: " ",
    backspace: "Backspace", delete: "Delete", del: "Delete", up: "ArrowUp", down: "ArrowDown",
    left: "ArrowLeft", right: "ArrowRight", arrowup: "ArrowUp", arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft", arrowright: "ArrowRight", pageup: "PageUp", pagedown: "PageDown",
    home: "Home", end: "End",
  };

  function parseChord(s) {
    var parts = String(s || "").split("+").map(function (p) {
      return p.trim();
    });
    var mods = {};
    var k = "";
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].toLowerCase();
      if (p === "ctrl" || p === "control") mods.ctrl = true;
      else if (p === "shift") mods.shift = true;
      else if (p === "alt" || p === "option") mods.alt = true;
      else if (p === "meta" || p === "cmd" || p === "win") mods.meta = true;
      else k = KEY_NAMES[p] || (parts[i].length === 1 ? parts[i] : parts[i]);
    }
    return { key: k, mods: mods };
  }

  function focusables() {
    var sel = "a[href],button,input:not([type=hidden]),select,textarea,[tabindex],[contenteditable=''],[contenteditable=true]";
    return Array.prototype.filter.call(doc.querySelectorAll(sel), function (el) {
      return el.tabIndex >= 0 && !isDisabled(el) && visible(el);
    });
  }

  function submitFrom(el) {
    var form = el.form || (el.closest && el.closest("form"));
    if (form && el.tagName === "INPUT") {
      if (form.requestSubmit) form.requestSubmit();
      else form.submit();
      return "Pressed Enter, which submitted the form.";
    }
    return "";
  }

  function pressKey(el, chord) {
    var c = parseChord(chord);
    if (!c.key) return fail('Say which key, e.g. "Enter" or "ctrl+a".');
    var proceed = key(el, "keydown", c.key, c.mods);
    var note = "";
    if (proceed) {
      var k = c.key;
      var tag = el.tagName;
      var role = roleOf(el);
      if (k === "Enter") {
        if (tag === "INPUT" && !c.mods.shift) note = submitFrom(el);
        else if (role === "button" || role === "link" || role === "clickable" || role === "menuitem" || role === "option" || role === "tab") {
          clickEl(el);
          note = "Pressed Enter on it.";
        } else if (tag === "TEXTAREA") {
          setNativeValue(el, el.value + "\n");
        }
      } else if (k === " " && (role === "checkbox" || role === "radio" || role === "button" || role === "switch")) {
        clickEl(el);
      } else if (k === "Tab") {
        var list = focusables();
        var i = list.indexOf(el);
        var next = list[(i + (c.mods.shift ? -1 : 1) + list.length) % list.length];
        if (next) {
          next.focus();
          note = "Focus moved.";
        }
      } else if (k === "Escape") {
        var dlg = el.closest && el.closest("dialog[open]");
        if (dlg && dlg.dispatchEvent(new win.Event("cancel", { cancelable: true }))) dlg.close();
      } else if (c.mods.ctrl && k.toLowerCase() === "a" && (tag === "INPUT" || tag === "TEXTAREA")) {
        el.select();
      } else if ((k === "Backspace" || k === "Delete") && (tag === "INPUT" || tag === "TEXTAREA") && !el.readOnly) {
        var s = el.selectionStart;
        var e = el.selectionEnd;
        var v = el.value;
        if (s != null && e != null && s !== e) setNativeValue(el, v.slice(0, s) + v.slice(e));
        else if (k === "Backspace") setNativeValue(el, v.slice(0, -1));
      } else if (tag === "SELECT" && (k === "ArrowDown" || k === "ArrowUp")) {
        var idx = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + (k === "ArrowDown" ? 1 : -1)));
        el.selectedIndex = idx;
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
      } else if (/^(PageDown|PageUp|ArrowDown|ArrowUp|Home|End)$/.test(k) && (el === doc.body || el === doc.documentElement)) {
        var sc = doc.scrollingElement || doc.documentElement;
        var step = k === "PageDown" ? win.innerHeight * 0.85 : k === "PageUp" ? -win.innerHeight * 0.85 : k === "ArrowDown" ? 60 : k === "ArrowUp" ? -60 : 0;
        if (k === "Home") sc.scrollTop = 0;
        else if (k === "End") sc.scrollTop = sc.scrollHeight;
        else sc.scrollTop += step;
      }
    }
    key(el, "keyup", c.key, c.mods);
    return ok(note || (proceed ? "" : "The page handled the key itself."));
  }

  function scrollableFrom(el) {
    for (var n = el; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
      var cs = win.getComputedStyle(n);
      if (n.scrollHeight > n.clientHeight + 4 && /(auto|scroll|overlay)/.test(cs.overflowY)) return n;
    }
    return doc.scrollingElement || doc.documentElement;
  }

  function matchOption(list, want) {
    var w = want.trim().toLowerCase();
    var exact = null;
    var partial = null;
    for (var i = 0; i < list.length; i++) {
      var label = list[i][1].trim().toLowerCase();
      if (label === w) {
        exact = list[i][0];
        break;
      }
      if (!partial && label.indexOf(w) >= 0) partial = list[i][0];
    }
    return exact || partial;
  }

  function act(a) {
    try {
      if (!a || typeof a !== "object") return fail("No action given.");
      var el;
      switch (a.kind) {
        case "click":
          el = need(a.ref);
          if (isDisabled(el)) return fail(a.ref + " is disabled.");
          if (roleOf(el) === "file") return fail("Choosing files has to be done by the user.");
          return clickEl(el);

        case "type": {
          el = need(a.ref);
          if (isPassword(el)) return fail("That's a password field. The user has to type passwords themselves.");
          if (isDisabled(el) || el.readOnly) return fail(a.ref + " can't be typed into right now.");
          var text = String(a.text == null ? "" : a.text);
          var replace = a.replace !== false;
          reveal(el);
          if (typeof el.focus === "function") el.focus({ preventScroll: true });
          var note = "";
          if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
            var want = replace ? text : el.value + text;
            setNativeValue(el, want);
            el.dispatchEvent(new win.Event("change", { bubbles: true }));
            if (el.value !== want) note = 'The field now holds "' + clean(el.value, 60) + '" — it may not accept that format.';
          } else if (el.isContentEditable) {
            var sel = win.getSelection();
            var range = doc.createRange();
            range.selectNodeContents(el);
            if (!replace) range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
            if (!doc.execCommand("insertText", false, text)) {
              el.textContent = replace ? text : el.textContent + text;
              el.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
            }
          } else {
            return fail(a.ref + " isn't a text field.");
          }
          if (a.submit) {
            var r = pressKey(el, "Enter");
            note = [note, r.note].filter(Boolean).join(" ");
          }
          return ok(note);
        }

        case "select": {
          el = need(a.ref);
          var option = String(a.option == null ? "" : a.option);
          if (el.tagName === "SELECT") {
            var opts = Array.prototype.map.call(el.options, function (o) {
              return [o, o.text || o.value];
            });
            var byValue = Array.prototype.find.call(el.options, function (o) {
              return o.value === option;
            });
            var hit = byValue || matchOption(opts, option);
            if (!hit) {
              return fail(
                'No option "' + option + '" in ' + a.ref + ". It has: " +
                  opts.slice(0, 25).map(function (p) { return clean(p[1], 40); }).join(", "),
              );
            }
            el.focus({ preventScroll: true });
            if (el.multiple) hit.selected = true;
            else el.value = hit.value;
            el.dispatchEvent(new win.Event("input", { bubbles: true }));
            el.dispatchEvent(new win.Event("change", { bubbles: true }));
            return ok('Chose "' + clean(hit.text, 60) + '".');
          }
          // An ARIA combobox or listbox: open it if needed, then click the option.
          var findOptions = function () {
            var scope = null;
            var ctl = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
            if (ctl) scope = doc.getElementById(ctl.split(/\s+/)[0]);
            var nodes = (scope || el).querySelectorAll("[role=option],option");
            if (!nodes.length && !scope) nodes = doc.querySelectorAll("[role=option]");
            return Array.prototype.filter
              .call(nodes, function (o) {
                return visible(o);
              })
              .map(function (o) {
                return [o, nameOf(o, "option")];
              });
          };
          var list = findOptions();
          if (!list.length) {
            clickEl(el);
            list = findOptions();
          }
          if (!list.length) return ok("Opened the list. Its options will show in the next screen update; click the one you want.");
          var pick = matchOption(list, option);
          if (!pick) {
            return fail('No option "' + option + '". The list has: ' + list.slice(0, 25).map(function (p) { return p[1]; }).join(", "));
          }
          clickEl(pick);
          return ok('Chose "' + nameOf(pick, "option") + '".');
        }

        case "press": {
          el = a.ref ? need(a.ref) : deepActive() || doc.body;
          return pressKey(el, a.key);
        }

        case "scroll": {
          var target = a.ref ? scrollableFrom(need(a.ref)) : doc.scrollingElement || doc.documentElement;
          var before = target.scrollTop;
          var dy = (a.direction === "up" ? -1 : 1) * Math.round(win.innerHeight * 0.8);
          target.scrollTop = before + dy;
          var after = target.scrollTop;
          if (after === before) return ok(a.direction === "up" ? "Already at the top." : "Already at the bottom.");
          var max = Math.max(1, target.scrollHeight - target.clientHeight);
          return ok("Scrolled " + (a.direction === "up" ? "up" : "down") + "; now " + Math.round((after / max) * 100) + "% of the way down.");
        }

        default:
          return fail("This page can't do " + JSON.stringify(a.kind) + ".");
      }
    } catch (e) {
      return fail(String((e && e.message) || e));
    }
  }

  // ------------------------------------------------------------------ showing

  var ring = null;
  var tag = null;
  var hideTimer = 0;

  function ensureOverlay() {
    if (host && host.isConnected) return;
    host = doc.createElement("hs-live-overlay");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block;";
    // DOM calls only: sites that enforce Trusted Types reject innerHTML.
    var root = host.attachShadow({ mode: "closed" });
    var style = doc.createElement("style");
    style.textContent =
      ".ring{position:fixed;border:2px solid #7c8cff;border-radius:8px;box-shadow:0 0 0 4px rgba(124,140,255,.28);transition:all .18s ease;opacity:0}" +
      ".tag{position:fixed;font:600 12px/1.2 system-ui,sans-serif;background:#5b6cff;color:#fff;padding:4px 9px;border-radius:999px;white-space:nowrap;max-width:340px;overflow:hidden;text-overflow:ellipsis;transition:all .18s ease;opacity:0}";
    ring = doc.createElement("div");
    ring.className = "ring";
    tag = doc.createElement("div");
    tag.className = "tag";
    root.appendChild(style);
    root.appendChild(ring);
    root.appendChild(tag);
    doc.documentElement.appendChild(host);
  }

  function highlight(ref, label, ms) {
    var el = lookup(ref);
    if (!el) return false;
    reveal(el);
    ensureOverlay();
    var r = el.getBoundingClientRect();
    ring.style.left = r.left - 4 + "px";
    ring.style.top = r.top - 4 + "px";
    ring.style.width = r.width + 8 + "px";
    ring.style.height = r.height + 8 + "px";
    ring.style.opacity = "1";
    tag.textContent = String(label || "");
    tag.style.left = Math.max(4, r.left - 4) + "px";
    tag.style.top = (r.top > 30 ? r.top - 30 : r.bottom + 8) + "px";
    tag.style.opacity = label ? "1" : "0";
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function () {
      if (ring) ring.style.opacity = "0";
      if (tag) tag.style.opacity = "0";
    }, Math.max(300, Number(ms) || 900));
    return true;
  }

  function readText(max) {
    max = Math.max(500, Math.min(Number(max) || 8000, 60000));
    var main = doc.querySelector("main,[role=main],article");
    var t = main ? main.innerText || "" : "";
    if (t.replace(/\s+/g, "").length < 200) t = doc.body ? doc.body.innerText || "" : "";
    t = t.replace(/[ \t ]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
    return t.length > max ? t.slice(0, max) + "\n… (cut at " + max + " characters)" : t;
  }

  function stop() {
    mo.disconnect();
    if (host && host.parentNode) host.parentNode.removeChild(host);
    delete win.__hsLive;
  }

  win.__hsLive = {
    v: VERSION,
    snapshot: fullSnapshot,
    drain: drain,
    act: act,
    highlight: highlight,
    text: readText,
    stop: stop,
  };
})(window);
