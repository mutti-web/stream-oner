'use strict';

/**
 * 設定・ダッシュボードで共通の小さなユーティリティ。
 */
(function (global) {
  function linesToArray(text) {
    return (text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  }

  function arrayToLines(arr) {
    return arr && arr.length ? arr.join('\n') : '';
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  const fbTimers = {};
  const FB_OK_MS = 4000;
  const FB_ERR_MS = 8000;

  function feedbackKind(type) {
    return type === 'err' ? 'err' : 'ok';
  }

  function feedbackIsOnScreen(el) {
    if (!el?.isConnected) return false;
    const panel = el.closest('.tab-panel');
    if (panel && !panel.classList.contains('active')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return rect.top >= 0 && rect.bottom <= window.innerHeight;
  }

  function showFbToast(msg, kind) {
    if (typeof document === 'undefined') return;
    let toast = document.getElementById('app-fb-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'app-fb-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.className = `app-fb app-fb-toast ${kind}`;
    clearTimeout(fbTimers.toast);
    fbTimers.toast = setTimeout(() => {
      toast.className = 'app-fb app-fb-toast';
    }, kind === 'err' ? FB_ERR_MS : FB_OK_MS);
  }

  function showFb(id, msg, type = 'ok') {
    const kind = feedbackKind(type);
    const el = typeof document !== 'undefined' && id ? document.getElementById(id) : null;
    if (el) {
      el.textContent = msg;
      el.className = `app-fb ${kind}`;
      clearTimeout(fbTimers[id]);
      fbTimers[id] = setTimeout(() => { el.className = 'app-fb'; }, kind === 'err' ? FB_ERR_MS : FB_OK_MS);
    }
    // 別タブや画面外の欄は見えないので、そのときだけ画面下に出す
    if (!feedbackIsOnScreen(el)) showFbToast(msg, kind);
  }

  function copyTextToClipboard(text, onDone) {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      if (typeof onDone === 'function') onDone();
    });
  }

  function wireAutoSavePanel(panelId, debouncedSave, opts = {}) {
    const panel = document.getElementById(panelId);
    if (!panel) return;
    const skip = new Set(opts.skipIds || []);
    const suppress = () => (opts.getSuppress?.() ?? 0) > 0;

    panel.addEventListener('change', (e) => {
      if (suppress() || skip.has(e.target.id)) return;
      debouncedSave();
    });
    panel.addEventListener('input', (e) => {
      if (suppress() || skip.has(e.target.id)) return;
      const tag = e.target.tagName;
      if (tag === 'MD-OUTLINED-TEXT-FIELD' || tag === 'MD-OUTLINED-SELECT' ||
          tag === 'TEXTAREA' || e.target.type === 'text' ||
          e.target.type === 'number' || e.target.type === 'password') {
        debouncedSave();
      }
    });
  }

  global.AppUtils = {
    linesToArray,
    arrayToLines,
    debounce,
    showFb,
    copyTextToClipboard,
    wireAutoSavePanel,
  };
})(typeof window !== 'undefined' ? window : global);
