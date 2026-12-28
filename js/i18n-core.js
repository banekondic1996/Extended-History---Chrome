/**
 * i18n-core.js - message lookup for the whole UI. Loaded FIRST (before history.js).
 * https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/API/i18n
 *
 * Default: plain browser.i18n.getMessage() - synchronous, follows the browser UI
 * language (preferred locale -> locale without region -> default_locale).
 *
 * browser.i18n has no way to ask for a *different* language than the browser's,
 * so the Language menu in Settings works by reading the chosen locale's
 * messages.json itself, synchronously (no async step => still no flash of
 * English) and answering _ehMsg() from it. Keys that language lacks fall back
 * to English (the default_locale). "auto" = don't override: use browser.i18n.
 *
 * The choice is kept in localStorage so it is readable synchronously at load.
 */
(function () {
  var LANG_KEY = 'eh_ui_lang';
  var code = 'auto', override = null, english = null;

  function readBundle(c) {            // synchronous read of a bundled locale file
    try {
      var x = new XMLHttpRequest();
      x.open('GET', browser.runtime.getURL('_locales/' + c + '/messages.json'), false);
      x.send();
      if (x.status === 200 || x.status === 0) return JSON.parse(x.responseText);
    } catch (e) {}
    return null;
  }

  try { code = localStorage.getItem(LANG_KEY) || 'auto'; } catch (e) {}
  if (code !== 'auto') {
    override = readBundle(code);
    if (override) english = (code === 'en') ? override : readBundle('en');
    else code = 'auto';               // unreadable/unknown locale: fall back to the browser language
  }

  // Same rules as browser.i18n: $name$ -> placeholder content, $1..$9 -> substitutions, $$ -> $
  function format(entry, subs) {
    var ph = {};
    Object.keys(entry.placeholders || {}).forEach(function (k) { ph[k.toLowerCase()] = entry.placeholders[k].content; });
    return entry.message
      .replace(/\$([A-Za-z0-9_@]+)\$/g, function (_, n) { var c = ph[n.toLowerCase()]; return c === undefined ? '' : c; })
      .replace(/\$([1-9])/g, function (_, i) { return (subs && subs[i - 1] !== undefined) ? subs[i - 1] : ''; })
      .replace(/\$\$/g, '$');
  }

  // Drop-in replacement for browser.i18n.getMessage(): returns '' for unknown keys.
  window._ehMsg = function (key, subs) {
    if (subs !== undefined && !Array.isArray(subs)) subs = [subs];
    if (override) {
      var e = override[key] || (english && english[key]);
      return e ? format(e, subs) : '';
    }
    return browser.i18n.getMessage(key, subs) || '';
  };

  // Code of the language in use, for Intl date formatting ("ru", "zh_CN", "en-US"...)
  window._ehUiLangChoice = code;
  window._currentLang = override ? code : browser.i18n.getUILanguage();

  // Month / weekday names in the language in use. Intl covers everything the browser
  // supports; Latin has no Intl data, so it is spelled out.
  var LA_MONTHS = ['Ianuarius','Februarius','Martius','Aprilis','Maius','Iunius','Iulius','Augustus','September','October','November','December'];
  var LA_DAYS = ['D','L','M','M','I','V','S'];
  function intlLocale() {
    var l = String(window._currentLang || 'en').replace('_', '-');
    return l.toLowerCase() === 'no' ? 'nb' : l;
  }
  window._ehMonthNames = function () {
    if (String(window._currentLang) === 'la') return LA_MONTHS.slice();
    try {
      var f = new Intl.DateTimeFormat(intlLocale(), { month: 'long' }), out = [];
      for (var i = 0; i < 12; i++) { var n = f.format(new Date(2021, i, 1)); out.push(n.charAt(0).toUpperCase() + n.slice(1)); }
      return out;
    } catch (e) { return ['January','February','March','April','May','June','July','August','September','October','November','December']; }
  };
  window._ehWeekdayInitials = function () {   // Sunday first
    if (String(window._currentLang) === 'la') return LA_DAYS.slice();
    try {
      var f = new Intl.DateTimeFormat(intlLocale(), { weekday: 'narrow' }), out = [];
      for (var i = 0; i < 7; i++) out.push(f.format(new Date(2021, 7, 1 + i)));  // 1 Aug 2021 = Sunday
      return out;
    } catch (e) { return ['S','M','T','W','T','F','S']; }
  };

  // Strings built in JavaScript (toasts, confirms...). Extra arguments become the
  // message's substitutions; if the key is missing the English fallback is used
  // with {0}, {1} filled in.
  window.tr = function (key, fallback, /* ...subs */) {
    var subs = Array.prototype.slice.call(arguments, 2).map(String);
    var text = window._ehMsg(key, subs);
    if (text) return text;
    return (fallback || '').replace(/\{(\d+)\}/g, function (_, i) { return subs[i] !== undefined ? subs[i] : ''; });
  };
})();


/**
 * EhExpr — the search box modes, switched from the box's right-click menu (only one can be on at a time).
 *   Default          every word must match the START of a word: "fien" finds "Fiennes", "ennes" does not.
 *   Lazy mode (L)    every word may appear ANYWHERE: "ennes" finds "Fiennes".
 *   Expression (*)   whole words with "*" wildcards, see below.
 *
 * "Expression mode"
 * Shared by history.html and popup.html (both load this file). The choice is remembered in localStorage.
 *   Every word is a WHOLE word: "cat" finds cat9, /cat/, #cat$ but not "catalog" or "bobcat" (only letters count as word characters).
 *   "*" opens a side:  cat* = starts with cat · *cat = ends with cat · *cat* = contains cat.
 *   EhExpr.on() / lazy()        → true while expression / lazy mode is on
 *   EhExpr.test(query, text)    → expression mode: does `text` match every word of `query`?
 *   EhExpr.match(query, text)   → the same for whichever mode is on
 *   EhExpr.attach(input, cb)    → badge + right-click item for a search <input>; cb() runs when the mode changes
 * The search box keeps the normal browser context menu; the background adds an "Expression mode" checkbox to it.
 */
(function () {
  'use strict';
  var KEY = 'eh_expr_mode', LAZY_KEY = 'eh_lazy_mode';
  var state = false, lazy = false;
  try { state = localStorage.getItem(KEY) === '1'; lazy = !state && localStorage.getItem(LAZY_KEY) === '1'; } catch (_) {}
  var inputs = [], listeners = [];
  function T(key, fb) { try { var v = (typeof window.tr === 'function') ? window.tr(key, fb) : fb; return typeof v === 'string' && v ? v : fb; } catch (_) { return fb; } }
  function tip() {
    return state ? T('expr_on_tip', 'Expression mode is on — right-click to turn it off')
         : lazy  ? T('lazy_on_tip', 'Lazy mode is on (words match anywhere) — right-click to turn it off') : '';
  }
  function refresh(rec) {
    rec.badge.style.display = (state || lazy) ? '' : 'none';
    rec.badge.textContent = lazy ? 'L' : '*';
    rec.badge.title = rec.input.title = tip();
  }
  function apply(expr, lz) {
    if (state === !!expr && lazy === !!lz) return;
    state = !!expr; lazy = !!lz;
    inputs.forEach(refresh);
    listeners.forEach(function (f) { try { f(); } catch (_) {} });
  }
  function save(expr, lz) {
    try { localStorage.setItem(KEY, expr ? '1' : '0'); localStorage.setItem(LAZY_KEY, lz ? '1' : '0'); } catch (_) {}
    apply(expr, lz);
  }
  function set(v)     { save(!!v, v ? false : lazy); }       // turning one mode on turns the other off
  function setLazy(v) { save(v ? false : state, !!v); }
  // changed from another page of the extension
  window.addEventListener('storage', function (e) {
    if (e.key !== KEY && e.key !== LAZY_KEY) return;
    try { apply(localStorage.getItem(KEY) === '1', localStorage.getItem(LAZY_KEY) === '1'); } catch (_) {}
  });

  // Lowercase + accents removed, so "jose" finds "José" (as the database's word index does)
  function fold(s) { return String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC'); }
  var matcherCache = {};
  function matcher(q) {
    var key = (lazy ? 'L' : 'W') + q, m = matcherCache[key];
    if (m) return m;
    var tests = [];
    String(q).split(/\s+/).filter(Boolean).forEach(function (word) {
      var w = fold(word), parts = lazy ? [] : w.split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
      if (!parts.length) { tests.push(function (hay) { return hay.indexOf(w) !== -1; }); return; }
      parts.forEach(function (p) {
        var re = new RegExp('(?<![\\p{L}\\p{N}\\p{M}])' + p, 'u');     // p holds only letters and digits
        tests.push(function (hay) { return re.test(hay); });
      });
    });
    m = function (text) { var hay = fold(text); return tests.every(function (t) { return t(hay); }); };
    matcherCache = {}; matcherCache[key] = m;
    return m;
  }
  function match(q, text) { return state ? test(q, text) : matcher(q)(text); }

  var termCache = {};
  function terms(q) {
    var t = termCache[q];
    if (!t) {
      var L = '\\p{L}'; t = [];
      String(q).split(/\s+/).filter(Boolean).forEach(function (term) {
        var p = term, openL = false, openR = false;
        if (p.charAt(0) === '*') { openL = true; p = p.replace(/^\*+/, ''); }
        if (p.charAt(p.length - 1) === '*') { openR = true; p = p.replace(/\*+$/, ''); }
        if (!p) return;
        var esc = p.split('*').map(function (x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('.*');
        var left = (!openL && /^\p{L}/u.test(p)) ? '(?<!' + L + ')' : '';
        var right = (!openR && /\p{L}$/u.test(p)) ? '(?!' + L + ')' : '';
        t.push(new RegExp(left + esc + right, 'iu'));
      });
      termCache = {}; termCache[q] = t;
    }
    return t;
  }
  function test(q, text) { return terms(q).every(function (r) { return r.test(text); }); }

  // ── native right-click menu ────────────────────────────────────────────────────────────────────────
  // The browser's own context menu is kept. The background adds an "Expression mode" checkbox to it (browser.contextMenus,
  // contexts:['editable']). Before the menu opens we tell the background whether the item should be shown (only for the
  // search boxes) and whether it is ticked; when clicked, the background broadcasts EH_EXPR_TOGGLE and set() runs here.
  function announce(show) {
    try { browser.runtime.sendMessage({ type: 'EH_EXPR_MENU', show: !!show, checked: state, lazy: lazy  }).catch(function () {}); } catch (_) {}
  }
  try {
    browser.runtime.onMessage.addListener(function (m) {
       if (m && m.type === 'EH_EXPR_TOGGLE') (m.mode === 'lazy' ? setLazy : set)(!!m.checked);
    });
  } catch (_) {}
  // A right-click anywhere else in the page hides the item again (it must not show up in other text fields)
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 2) return;
    var isSearch = inputs.some(function (r) { return r.input === e.target; });
    if (!isSearch && e.target && e.target.closest && e.target.closest('input,textarea,[contenteditable]')) announce(false);
  }, true);

  function attach(input, onChange) {
    if (!input || inputs.some(function (r) { return r.input === input; })) return;
    var host = input.parentElement;
    if (host && getComputedStyle(host).position === 'static') host.style.position = 'relative';
    var badge = document.createElement('span');
    badge.textContent = '*';
    badge.title = T('expr_on_tip', 'Expression mode is on — right-click to turn it off');
    badge.style.cssText = 'position:absolute;right:34px;top:50%;transform:translateY(-50%);padding:1px 7px;border-radius:5px;font:700 12px ui-monospace,Consolas,monospace;' +
      'color:var(--accent,#3b9eff);border:1px solid var(--accent,#3b9eff);pointer-events:none;display:none;line-height:1.5';
    if (host) host.appendChild(badge);
    var rec = { input: input, badge: badge };
    inputs.push(rec);
    if (onChange) listeners.push(onChange);
    refresh(rec);
    // mousedown comes before contextmenu, which gives the background time to show/tick the item
    input.addEventListener('mousedown', function (e) { if (e.button === 2) announce(true); });
    input.addEventListener('keydown', function (e) { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) announce(true); });
    // Fallback shortcut inside the search box
    input.addEventListener('keydown', function (e) {
      if (e.ctrlKey && e.altKey && (e.key === 'e' || e.key === 'E')) { e.preventDefault(); set(!state); }
    });
  }
  window.EhExpr = { on: function () { return state; }, lazy: function () { return lazy; }, set: set, setLazy: setLazy, test: test, match: match, attach: attach };
})();
