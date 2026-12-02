/**
 * Dotflowy zh-CN overlay (plan B: no changes to upstream `src/`).
 *
 * Injected by the host into every HTML response when HOST_LOCALE is set. It
 * rewrites English UI text in the DOM using a dictionary, and keeps doing so
 * for anything React renders later.
 *
 * Deliberately a DOM overlay, not an i18n framework:
 *   - upstream files stay byte-identical, so `git diff upstream/main` stays empty
 *   - the dictionary lives in zh/dict.json and is fetched at page load, so
 *     wording can be fixed without rebuilding the client
 *   - the cost is that sentences assembled from several text nodes (JSX with
 *     interpolated values) cannot be matched; those stay English by design.
 *
 * Escape hatches: `translate="no"`, `data-i18n-skip`, and any `[contenteditable]`
 * subtree (the outline itself) are never touched.
 */
(function () {
  "use strict";

  var SKIP_SELECTOR =
    '[contenteditable],[data-node-id],.node-text,.outline-node,[translate="no"],[data-i18n-skip],script,style,code,pre,textarea,svg,canvas,input,select,option';
  // Attributes live on elements that text translation must skip (a note's chip
  // is inside [data-node-id]; a search box is an <input>). Keep two lists:
  // user content never gets its attributes rewritten either, but form controls
  // do get their placeholders translated.
  var ATTR_SKIP_SELECTOR =
    '[data-node-id],.node-text,.outline-node,[translate="no"],[data-i18n-skip],script,style,code,pre,svg,canvas';
  var ATTRS = ["placeholder", "title", "alt", "aria-label", "aria-description", "aria-placeholder"];
  var CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  var HAS_WORD = /[A-Za-z]{2}/;

  var phrases = Object.create(null);
  var lower = Object.create(null);
  var patterns = [];
  var lang = "zh-CN";
  var applied = new WeakMap(); // text node -> value we wrote, to break feedback loops
  var stats = { texts: 0, attrs: 0, misses: 0, seen: 0 };

  function normalize(s) {
    return s.replace(/\u2026/g, "...").replace(/\s+/g, " ").trim();
  }

  function lookup(core) {
    if (!core || !HAS_WORD.test(core) || CJK.test(core)) return null;
    // Long paragraphs are legal dictionary keys (settings copy runs past 200
    // characters); only skip runaway text such as serialized blobs.
    if (core.length > 400) return null;
    stats.seen++;
    var key = normalize(core);
    if (phrases[key] !== undefined) return phrases[key];
    if (lower[key.toLowerCase()] !== undefined) return lower[key.toLowerCase()];
    for (var i = 0; i < patterns.length; i++) {
      var m = patterns[i].re.exec(key);
      if (m) return expand(patterns[i].replace, m);
    }
    stats.misses++;
    return null;
  }

  // `{1}` inserts a capture group translated as a phrase of its own, so one
  // pattern can cover a whole family ("Theme: ${label}" → "主题：{1}") without
  // repeating every label. `$1` still inserts the raw capture.
  function expand(template, m) {
    return template.replace(/\{(\d)\}|\$(\d)/g, function (token, braced, dollar) {
      var raw = m[Number(braced || dollar)];
      if (raw === undefined) return token;
      if (!braced) return raw;
      var key = normalize(raw);
      if (phrases[key] !== undefined) return phrases[key];
      if (lower[key.toLowerCase()] !== undefined) return lower[key.toLowerCase()];
      return raw;
    });
  }

  function translateText(raw) {
    var lead = raw.match(/^\s*/)[0];
    var tail = raw.match(/\s*$/)[0];
    var core = raw.slice(lead.length, raw.length - tail.length);
    var out = lookup(core);
    return out === null ? null : lead + out + tail;
  }

  function insideSkipped(node) {
    var el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.closest) return true;
    if (el.closest(SKIP_SELECTOR)) return true;
    // Never touch the app chrome's own translated attributes twice.
    return false;
  }

  function doText(node) {
    var raw = node.data;
    if (!raw) return;
    if (applied.get(node) === raw) return;
    var next = translateText(raw);
    if (next === null || next === raw) return;
    applied.set(node, next);
    node.data = next;
    stats.texts++;
  }

  function doAttrs(el) {
    if (el.closest && el.closest(ATTR_SKIP_SELECTOR)) return;
    if (el.isContentEditable === true) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var name = ATTRS[i];
      var value = el.getAttribute(name);
      if (!value) continue;
      if (el.getAttribute("data-i18n-" + name) === value) continue;
      var next = translateText(value);
      if (next === null || next === value) continue;
      el.setAttribute(name, next);
      el.setAttribute("data-i18n-" + name, next);
      stats.attrs++;
    }
  }

  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      if (!insideSkipped(root)) doText(root);
      return;
    }
    if (root.nodeType !== 1) return;
    if (root.matches && root.matches(SKIP_SELECTOR)) {
      // Skipped elements own no translatable text, but they can still carry a
      // placeholder of their own (an <input> inside the sign-in form), and
      // React rewrites that attribute on every render.
      if (root.tagName !== "SCRIPT") doAttrs(root);
      return;
    }
    if (root.tagName !== "SCRIPT") doAttrs(root);
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      // Every text node must pass the skip test on its own: [data-node-id]
      // subtrees contain plenty of short Latin words that also appear in the
      // dictionary ("Today", "Daily"), and rewriting those edits the user's
      // outline.
      if (node.nodeType === 3) {
        if (!insideSkipped(node)) doText(node);
      } else if (node.tagName !== "SCRIPT" && node.tagName !== "STYLE") doAttrs(node);
    }
  }

  var pending = new Set();
  var scheduled = false;

  function flush() {
    scheduled = false;
    // React owns <html lang="en"> and rewrites it on hydration, so keep
    // re-asserting the locale on every pass.
    if (document.documentElement.lang !== lang) document.documentElement.lang = lang;
    // The router swaps <title> on navigation; <title> lives in <head>, which
    // walk() never visits.
    applyTitle();
    pending.forEach(function (node) {
      if (!node.isConnected) return;
      // walk() already knows the difference between "no translatable text"
      // (inside [data-node-id]) and "no text but still an attribute to fix"
      // (an <input placeholder>), so let it decide instead of pre-filtering.
      if (node.nodeType === 1) walk(node);
      else if (node.nodeType === 3) {
        if (!insideSkipped(node)) doText(node);
      }
    });
    pending.clear();
  }

  function queue(node) {
    pending.add(node);
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(flush);
  }

  function observe() {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === "characterData") queue(r.target);
        else if (r.type === "attributes") queue(r.target);
        else for (var j = 0; j < r.addedNodes.length; j++) queue(r.addedNodes[j]);
      }
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS.concat(["lang"]),
    });
  }

  // The app ships a Latin-only stack (--font-sans: "Geist Variable"). Keeping
  // Geist first preserves the brand's Latin shapes; the CJK faces behind it
  // only apply to ideographs, so Chinese stops falling back to a serif default.
  function injectFontStack() {
    if (!/^zh/.test(lang)) return;
    var style = document.createElement("style");
    style.setAttribute("data-i18n", "font-stack");
    style.textContent =
      ':root{--font-sans:"Geist Variable","PingFang SC","Hiragino Sans GB",' +
      '"Microsoft YaHei","Noto Sans SC","Source Han Sans SC","WenQuanYi Micro Hei",sans-serif}' +
      ':root{--font-heading:var(--font-sans)}';
    (document.head || document.documentElement).appendChild(style);
  }

  function applyTitle() {
    var full = lookup(document.title);
    if (full) {
      document.title = full;
      return;
    }
    // Page titles are "<Page> — Dotflowy"; translate the head, keep the brand.
    var parts = document.title.split(" — ");
    if (parts.length === 2) {
      var head = lookup(parts[0]);
      if (head) document.title = head + " — " + parts[1];
    }
  }

  function start(dict) {
    var raw = dict.phrases || {};
    for (var k in raw) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      // Keys are normalized on load (`` ellipsis → "...", collapsed spaces) so
      // dictionary authors can paste text straight out of the UI.
      var key = normalize(k);
      phrases[key] = raw[k];
      lower[key.toLowerCase()] = raw[k];
    }
    patterns = (dict.patterns || []).map(function (p) {
      return { re: new RegExp(p.pattern), replace: p.replace };
    });

    document.documentElement.lang = dict.lang || "zh-CN";
    lang = document.documentElement.lang;
    injectFontStack();
    walk(document.body);
    applyTitle();
    observe();

    window.__dotflowyI18n = {
      stats: stats,
      dict: function () {
        return { phrases: phrases, patterns: patterns };
      },
      rescan: function () {
        walk(document.body);
        applyTitle();
      },
    };
  }

  var url = "/__i18n/dict.json";
  fetch(url, { cache: "no-cache" })
    .then(function (r) {
      if (!r.ok) throw new Error("dict " + r.status);
      return r.json();
    })
    .then(start)
    .catch(function (err) {
      console.warn("[i18n] overlay disabled:", err);
    });
})();
