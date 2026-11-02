'use strict';

const DEFAULT_UA = 'VLC/3.0.20 LibVLC/3.0.20';

async function httpGet(url, { userAgent, referer, timeoutMs = 30000, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Aikakatkaisu: ${url}`)), timeoutMs);
  if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  try {
    const headers = { 'User-Agent': userAgent || DEFAULT_UA, Accept: '*/*' };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} (${redact(url)})`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function getText(url, opts) {
  const res = await httpGet(url, opts);
  return res.text();
}

async function getJson(url, opts) {
  const res = await httpGet(url, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Palvelin ei palauttanut JSONia (${redact(url)})`);
  }
}

// Hide credentials from error messages and logs.
function redact(url) {
  return String(url)
    .replace(/(password=)[^&]+/gi, '$1***')
    .replace(/(username=)[^&]+/gi, '$1***')
    .replace(/\/(live|movie|series)\/[^/]+\/[^/]+\//, '/$1/***/***/');
}

module.exports = { httpGet, getText, getJson, redact, DEFAULT_UA };
