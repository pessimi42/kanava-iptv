'use strict';
/* global window, document */

window.U = (() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function h(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const hm = (ms) => {
    const d = new Date(ms);
    return `${pad(d.getHours())}.${pad(d.getMinutes())}`;
  };
  const dur = (sec) => {
    if (!Number.isFinite(sec)) return '';
    sec = Math.max(0, Math.floor(sec));
    const h_ = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h_ ? `${h_}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  };
  const dayLabel = (ms) => {
    const d = new Date(ms);
    const today = new Date();
    const diff = Math.round((new Date(d.toDateString()) - new Date(today.toDateString())) / 86400e3);
    if (diff === 0) return 'Tänään';
    if (diff === 1) return 'Huomenna';
    if (diff === -1) return 'Eilen';
    return d.toLocaleDateString('fi-FI', { weekday: 'long', day: 'numeric', month: 'numeric' });
  };

  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');

  function initials(name) {
    const w = String(name || '?')
      .replace(/^[A-Z]{2,3}\s*[:|-]\s*/, '')
      .split(/\s+/)
      .filter(Boolean);
    return (w[0]?.[0] || '?').toUpperCase() + (w[1]?.[0] || '').toUpperCase();
  }

  function logoHtml(item) {
    const ini = esc(initials(item.name));
    if (!item.logo) return `<div class="logo">${ini}</div>`;
    return `<div class="logo"><img loading="lazy" src="${esc(item.logo)}" alt="" onerror="this.replaceWith(document.createTextNode('${ini}'))"></div>`;
  }

  function debounce(fn, ms) {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  }

  let toastTimer;
  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('err', Boolean(isErr));
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isErr ? 6000 : 2500);
  }

  const ADULT_RE = /\b(adult|adults|xxx|18\+|\+18|porn|aikuis|erotic|erotiikka)\b/i;

  const ICON = {
    play: '<svg class="fill" viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>',
    pause: '<svg class="fill" viewBox="0 0 24 24"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
    vol: '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4zM17 9l5 6M22 9l-5 6"/></svg>',
    full: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    theater: '<svg viewBox="0 0 24 24"><path d="M3 6h18v12H3z"/></svg>',
    ext: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  };

  return { $, $$, esc, h, hm, dur, dayLabel, norm, initials, logoHtml, debounce, toast, ADULT_RE, ICON, pad };
})();
