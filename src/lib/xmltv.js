'use strict';

// Dependency-free streaming XMLTV parser. EPG files are often tens or hundreds
// of megabytes, so we parse chunk by chunk and keep only programmes inside a
// time window (default: 12 h back, 72 h forward).

const zlib = require('zlib');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function stripCdata(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function textOf(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decodeEntities(stripCdata(m[1])).trim() : '';
}

function attrsOf(openTag) {
  const attrs = {};
  const re = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(openTag))) attrs[m[1]] = decodeEntities(m[3] ?? m[4]);
  return attrs;
}

// "20261102101500 +0200" -> epoch ms
function parseXmltvTime(s) {
  if (!s) return NaN;
  const m = s.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?\s*([+-]\d{2}:?\d{2}|Z)?/);
  if (!m) return NaN;
  const [, y, mo, d, h = '00', mi = '00', se = '00', tz] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  if (tz && tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const digits = tz.replace(/[+:-]/g, '');
    const offMin = parseInt(digits.slice(0, 2), 10) * 60 + parseInt(digits.slice(2, 4), 10);
    ms -= sign * offMin * 60000;
  }
  return ms;
}

class XmltvParser {
  constructor({ from = Date.now() - 12 * 3600e3, to = Date.now() + 72 * 3600e3 } = {}) {
    this.from = from;
    this.to = to;
    this.buf = '';
    this.channels = {}; // id -> { id, names: [], icon }
    this.programmes = {}; // channelId -> [{ start, stop, title, desc, category }]
    this.count = 0;
  }

  push(chunk) {
    this.buf += chunk;
    let consumed = 0;
    const re = /<(channel|programme)\b[^>]*?(\/>|>[\s\S]*?<\/\1>)/g;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(this.buf))) {
      this._element(m[1], m[0]);
      consumed = re.lastIndex;
    }
    // Keep the unconsumed tail, but never let the buffer grow unbounded when
    // the file contains elements we do not care about.
    let tail = this.buf.slice(consumed);
    const nextOpen = tail.search(/<(channel|programme)\b/);
    if (nextOpen > 0) tail = tail.slice(nextOpen);
    else if (nextOpen === -1 && tail.length > 4096) tail = tail.slice(-4096);
    this.buf = tail;
  }

  _element(tag, xml) {
    const openEnd = xml.indexOf('>');
    const attrs = attrsOf(xml.slice(0, openEnd));
    if (tag === 'channel') {
      const names = [];
      const re = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/gi;
      let m;
      while ((m = re.exec(xml))) names.push(decodeEntities(stripCdata(m[1])).trim());
      const icon = (xml.match(/<icon\b[^>]*src\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
      this.channels[attrs.id] = { id: attrs.id, names, icon };
      return;
    }
    const start = parseXmltvTime(attrs.start);
    const stop = parseXmltvTime(attrs.stop) || start + 30 * 60e3;
    if (!Number.isFinite(start) || stop < this.from || start > this.to) return;
    const list = (this.programmes[attrs.channel] ||= []);
    list.push({
      start,
      stop,
      title: textOf(xml, 'title'),
      desc: textOf(xml, 'desc'),
      category: textOf(xml, 'category'),
    });
    this.count++;
  }

  finish() {
    for (const list of Object.values(this.programmes)) list.sort((a, b) => a.start - b.start);
    return { channels: this.channels, programmes: this.programmes, count: this.count };
  }
}

// Parses a whole buffer (gzip detected by magic bytes).
function parseXmltvBuffer(buffer, opts) {
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) buffer = zlib.gunzipSync(buffer);
  const p = new XmltvParser(opts);
  const text = buffer.toString('utf8');
  const step = 1 << 20;
  for (let i = 0; i < text.length; i += step) p.push(text.slice(i, i + step));
  return p.finish();
}

// Streams a web ReadableStream (from fetch) through the parser.
async function parseXmltvStream(webStream, opts) {
  const p = new XmltvParser(opts);
  const reader = webStream.getReader();
  let gunzip = null;
  const decoder = new TextDecoder('utf-8');
  let first = true;
  let gzDone;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (first) {
      first = false;
      if (value[0] === 0x1f && value[1] === 0x8b) {
        gunzip = zlib.createGunzip();
        gunzip.on('data', (d) => p.push(decoder.decode(d, { stream: true })));
        gzDone = new Promise((res, rej) => {
          gunzip.on('end', res);
          gunzip.on('error', rej);
        });
      }
    }
    if (gunzip) {
      if (!gunzip.write(value)) await new Promise((r) => gunzip.once('drain', r));
    } else {
      p.push(decoder.decode(value, { stream: true }));
    }
  }
  if (gunzip) {
    gunzip.end();
    await gzDone;
  }
  p.push(decoder.decode());
  return p.finish();
}

function normalizeName(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\b(hd|fhd|uhd|4k|sd|hevc|h265|\+1)\b/g, '')
    .replace(/^[a-z]{2,3}\s*[:|-]\s*/, '') // "FI: Yle TV1" -> "yle tv1"
    .replace(/[^a-z0-9]/g, '');
}

// Builds a lookup from channel -> programmes using tvg-id first, then names.
function buildEpgIndex(epg) {
  const byName = new Map();
  for (const ch of Object.values(epg.channels)) {
    for (const n of ch.names) byName.set(normalizeName(n), ch.id);
  }
  const lowerIds = new Map(Object.keys(epg.programmes).map((k) => [k.toLowerCase(), k]));
  return function resolve(epgId, name) {
    if (epgId) {
      if (epg.programmes[epgId]) return epgId;
      const lid = lowerIds.get(epgId.toLowerCase());
      if (lid) return lid;
    }
    const byN = byName.get(normalizeName(name));
    return byN && epg.programmes[byN] ? byN : null;
  };
}

module.exports = {
  XmltvParser,
  parseXmltvBuffer,
  parseXmltvStream,
  parseXmltvTime,
  buildEpgIndex,
  normalizeName,
};
