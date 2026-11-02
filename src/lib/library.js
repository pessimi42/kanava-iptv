'use strict';

// Loads sources (M3U or Xtream), caches them, and serves EPG lookups.

const fs = require('fs');
const { parseM3U } = require('./m3u');
const { XtreamClient } = require('./xtream');
const { parseXmltvStream, parseXmltvBuffer, buildEpgIndex } = require('./xmltv');
const { getText, httpGet, redact } = require('./net');

const PLAYLIST_TTL = 12 * 3600e3;
const EPG_TTL = 8 * 3600e3;

class Library {
  constructor({ cache, getSecret, log = console.log }) {
    this.cache = cache;
    this.getSecret = getSecret; // (source) -> plaintext password
    this.log = log;
    this.data = new Map(); // sourceId -> { live, movies, series, epgUrls, loadedAt, account }
    this.epg = new Map(); // sourceId -> { programmes, resolve, loadedAt }
    this.epgLoading = new Map();
  }

  client(source) {
    return new XtreamClient({
      server: source.server,
      username: source.username,
      password: this.getSecret(source),
      userAgent: source.userAgent,
      outputFormat: source.outputFormat,
    });
  }

  async test(source) {
    if (source.type === 'xtream') return this.client(source).login();
    const res = await this._loadM3U(source);
    return { channels: res.live.length, movies: res.movies.length };
  }

  async load(source, { force = false } = {}) {
    if (!force) {
      const mem = this.data.get(source.id);
      if (mem) return mem;
      const cached = this.cache.read(`pl-${source.id}`);
      if (cached && Date.now() - cached.loadedAt < PLAYLIST_TTL) {
        this.data.set(source.id, cached);
        return cached;
      }
    }
    let result;
    if (source.type === 'xtream') {
      const c = this.client(source);
      const account = await c.login();
      result = await c.loadAll(source.id);
      result.account = account;
    } else {
      result = await this._loadM3U(source);
    }
    result.loadedAt = Date.now();
    this.data.set(source.id, result);
    this.cache.write(`pl-${source.id}`, result);
    this.log(`[library] ${source.name}: ${result.live.length} live, ${result.movies.length} vod, ${result.series.length} series`);
    return result;
  }

  async _loadM3U(source) {
    let text;
    if (source.filePath) text = fs.readFileSync(source.filePath, 'utf8');
    else text = await getText(source.url, { userAgent: source.userAgent, timeoutMs: 120000 });
    if (!/#EXTM3U|#EXTINF/i.test(text.slice(0, 5000))) throw new Error('Tiedosto ei näytä M3U-soittolistalta');
    return parseM3U(text, { sourceId: source.id });
  }

  // EPG ---------------------------------------------------------------

  epgUrlsFor(source) {
    if (source.epgUrl) return source.epgUrl.split(/[,\s]+/).filter(Boolean);
    return this.data.get(source.id)?.epgUrls || [];
  }

  loadEpg(source, { force = false } = {}) {
    if (this.epgLoading.has(source.id)) return this.epgLoading.get(source.id);
    const job = this._loadEpg(source, force).finally(() => this.epgLoading.delete(source.id));
    this.epgLoading.set(source.id, job);
    return job;
  }

  async _loadEpg(source, force) {
    const mem = this.epg.get(source.id);
    if (!force && mem && Date.now() - mem.loadedAt < EPG_TTL) return summary(mem);
    if (!force) {
      const cached = this.cache.read(`epg-${source.id}`);
      if (cached && Date.now() - cached.loadedAt < EPG_TTL) {
        const entry = { ...cached, resolve: buildEpgIndex(cached) };
        this.epg.set(source.id, entry);
        return summary(entry);
      }
    }
    const urls = this.epgUrlsFor(source);
    if (!urls.length) return { channels: 0, programmes: 0, loadedAt: null };

    const merged = { channels: {}, programmes: {}, count: 0 };
    for (const url of urls) {
      try {
        let part;
        if (/^file:|^[a-z]:\\|^\//i.test(url)) {
          part = parseXmltvBuffer(fs.readFileSync(url.replace(/^file:\/\//, '')));
        } else {
          const res = await httpGet(url, { userAgent: source.userAgent, timeoutMs: 300000 });
          part = await parseXmltvStream(res.body);
        }
        Object.assign(merged.channels, part.channels);
        for (const [k, v] of Object.entries(part.programmes)) {
          if (!merged.programmes[k]) merged.programmes[k] = v;
        }
        merged.count += part.count;
      } catch (e) {
        this.log(`[epg] ${redact(url)}: ${e.message}`);
      }
    }
    merged.loadedAt = Date.now();
    this.cache.write(`epg-${source.id}`, merged);
    const entry = { ...merged, resolve: buildEpgIndex(merged) };
    this.epg.set(source.id, entry);
    this.log(`[epg] ${source.name}: ${merged.count} ohjelmaa`);
    return summary(entry);
  }

  // channels: [{ id, epgId, name }] -> { [id]: [programmes in window] }
  epgFor(sourceId, channels, from, to) {
    const e = this.epg.get(sourceId);
    if (!e) return {};
    const out = {};
    for (const ch of channels) {
      const key = e.resolve(ch.epgId, ch.epgName || ch.name);
      if (!key) continue;
      const list = e.programmes[key];
      out[ch.id] = list.filter((p) => p.stop > from && p.start < to);
    }
    return out;
  }

  async seriesInfo(source, seriesId) {
    return this.client(source).seriesInfo(seriesId, source.id);
  }

  async movieInfo(source, streamId) {
    return this.client(source).movieInfo(streamId);
  }

  catchupUrl(source, item, startMs, stopMs) {
    const minutes = Math.max(1, Math.round((stopMs - startMs) / 60000));
    if (source.type === 'xtream' && item.streamId) return this.client(source).timeshiftUrl(item.streamId, startMs, minutes);
    // Common M3U catch-up conventions
    const sec = Math.floor(startMs / 1000);
    const dur = minutes * 60;
    if (item.catchup === 'append' || item.catchup === 'default') {
      const sep = item.url.includes('?') ? '&' : '?';
      return `${item.url}${sep}utc=${sec}&lutc=${Math.floor(Date.now() / 1000)}`;
    }
    if (item.catchup === 'flussonic' || item.catchup === 'fs') {
      return item.url.replace(/\/[^/]*\.(m3u8|ts)(\?.*)?$/, `/index-${sec}-${dur}.$1$2`);
    }
    return null;
  }

  forget(sourceId) {
    this.data.delete(sourceId);
    this.epg.delete(sourceId);
    this.cache.remove(`pl-${sourceId}`);
    this.cache.remove(`epg-${sourceId}`);
  }
}

function summary(e) {
  return { channels: Object.keys(e.programmes).length, programmes: e.count, loadedAt: e.loadedAt };
}

module.exports = { Library };
