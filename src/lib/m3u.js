'use strict';

// Parses an M3U / M3U8 playlist (the "extended" IPTV flavour) into channels.
// Supports: #EXTM3U url-tvg / x-tvg-url, #EXTINF attributes (tvg-id, tvg-name,
// tvg-logo, group-title, catchup...), #EXTGRP, #EXTVLCOPT http-user-agent /
// http-referrer, and Kodi-style "url|User-Agent=..." suffixes.

function parseAttributes(str) {
  const attrs = {};
  const re = /([\w-]+)=("([^"]*)"|'([^']*)'|([^\s,]+))/g;
  let m;
  while ((m = re.exec(str))) {
    attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

// Splits "#EXTINF:-1 key="v, with comma",Display name" at the first comma
// that is not inside quotes.
function splitExtinf(line) {
  const body = line.slice(line.indexOf(':') + 1);
  let inQuote = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inQuote) {
      if (c === inQuote) inQuote = null;
    } else if (c === '"' || c === "'") {
      inQuote = c;
    } else if (c === ',') {
      return { head: body.slice(0, i), name: body.slice(i + 1).trim() };
    }
  }
  return { head: body, name: '' };
}

function guessKind(url, attrs) {
  const u = url.toLowerCase().split('?')[0];
  if (/\/movie\//.test(u)) return 'movie';
  if (/\/series\//.test(u)) return 'episode';
  if (/\.(mp4|mkv|avi|mov|webm)$/.test(u) && !attrs['tvg-id']) return 'movie';
  return 'live';
}

function parseUrlOptions(raw) {
  // Kodi style: http://host/stream.ts|User-Agent=Foo&Referer=Bar
  const pipe = raw.indexOf('|');
  if (pipe === -1) return { url: raw, headers: {} };
  const headers = {};
  for (const part of raw.slice(pipe + 1).split('&')) {
    const eq = part.indexOf('=');
    if (eq > 0) headers[part.slice(0, eq).toLowerCase()] = decodeURIComponent(part.slice(eq + 1));
  }
  return { url: raw.slice(0, pipe), headers };
}

function parseM3U(text, { sourceId = 'm3u' } = {}) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const result = { epgUrls: [], live: [], movies: [], series: [] };
  let pending = null;
  let pendingGroup = null;
  let pendingOpts = {};
  let index = 0;

  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTM3U')) {
      const attrs = parseAttributes(line);
      const tvg = attrs['url-tvg'] || attrs['x-tvg-url'] || '';
      for (const u of tvg.split(',')) if (u.trim()) result.epgUrls.push(u.trim());
      continue;
    }
    if (line.startsWith('#EXTINF')) {
      const { head, name } = splitExtinf(line);
      pending = { attrs: parseAttributes(head), name };
      continue;
    }
    if (line.startsWith('#EXTGRP:')) {
      pendingGroup = line.slice(8).trim();
      continue;
    }
    if (line.startsWith('#EXTVLCOPT:')) {
      const opt = line.slice(11);
      const eq = opt.indexOf('=');
      if (eq > 0) pendingOpts[opt.slice(0, eq).trim().toLowerCase()] = opt.slice(eq + 1).trim();
      continue;
    }
    if (line.startsWith('#')) continue;

    // A URL line
    const { url, headers } = parseUrlOptions(line);
    const attrs = pending?.attrs || {};
    const name = pending?.name || attrs['tvg-name'] || url.split('/').pop();
    const ua = headers['user-agent'] || pendingOpts['http-user-agent'];
    const referer = headers['referer'] || pendingOpts['http-referrer'];
    const item = {
      id: `${sourceId}:${index++}`,
      name,
      url,
      logo: attrs['tvg-logo'] || '',
      group: attrs['group-title'] || pendingGroup || 'Muut',
      epgId: attrs['tvg-id'] || '',
      epgName: attrs['tvg-name'] || name,
      catchup: attrs['catchup'] || attrs['catchup-type'] || '',
      catchupDays: Number(attrs['catchup-days'] || attrs['tvg-rec'] || 0) || 0,
    };
    if (ua) item.userAgent = ua;
    if (referer) item.referer = referer;

    const kind = guessKind(url, attrs);
    if (kind === 'movie') result.movies.push({ ...item, type: 'movie' });
    else if (kind === 'episode') result.movies.push({ ...item, type: 'movie' });
    else result.live.push({ ...item, type: 'live' });

    pending = null;
    pendingGroup = null;
    pendingOpts = {};
  }
  return result;
}

module.exports = { parseM3U, parseAttributes, splitExtinf };
