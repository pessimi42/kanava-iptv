'use strict';

// Xtream Codes "player_api.php" client.

const { getJson } = require('./net');

function normalizeServer(server) {
  let s = String(server || '').trim();
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/+$/, '').replace(/\/player_api\.php.*$/i, '');
}

class XtreamClient {
  constructor({ server, username, password, userAgent, outputFormat }) {
    this.base = normalizeServer(server);
    this.username = username;
    this.password = password;
    this.userAgent = userAgent;
    this.outputFormat = outputFormat || 'auto';
  }

  api(action, params = {}) {
    const q = new URLSearchParams({ username: this.username, password: this.password });
    if (action) q.set('action', action);
    for (const [k, v] of Object.entries(params)) q.set(k, v);
    return getJson(`${this.base}/player_api.php?${q}`, { userAgent: this.userAgent, timeoutMs: 60000 });
  }

  async login() {
    const info = await this.api();
    if (!info || !info.user_info) throw new Error('Kirjautuminen epäonnistui: tuntematon vastaus');
    if (String(info.user_info.auth) !== '1') throw new Error('Väärä käyttäjätunnus tai salasana');
    const formats = info.user_info.allowed_output_formats || [];
    if (this.outputFormat === 'auto') {
      this.outputFormat = formats.includes('m3u8') ? 'm3u8' : 'ts';
    }
    return {
      status: info.user_info.status,
      expires: info.user_info.exp_date ? Number(info.user_info.exp_date) * 1000 : null,
      maxConnections: Number(info.user_info.max_connections) || null,
      activeConnections: Number(info.user_info.active_cons) || 0,
      formats,
    };
  }

  liveUrl(id) {
    return `${this.base}/live/${enc(this.username)}/${enc(this.password)}/${id}.${this.outputFormat}`;
  }
  movieUrl(id, ext) {
    return `${this.base}/movie/${enc(this.username)}/${enc(this.password)}/${id}.${ext || 'mp4'}`;
  }
  episodeUrl(id, ext) {
    return `${this.base}/series/${enc(this.username)}/${enc(this.password)}/${id}.${ext || 'mp4'}`;
  }
  epgUrl() {
    const q = new URLSearchParams({ username: this.username, password: this.password });
    return `${this.base}/xmltv.php?${q}`;
  }

  async loadAll(sourceId) {
    const [liveCats, live, vodCats, vod, seriesCats, series] = await Promise.all([
      this.api('get_live_categories').catch(() => []),
      this.api('get_live_streams').catch(() => []),
      this.api('get_vod_categories').catch(() => []),
      this.api('get_vod_streams').catch(() => []),
      this.api('get_series_categories').catch(() => []),
      this.api('get_series').catch(() => []),
    ]);
    const catName = (cats) => {
      const m = new Map((Array.isArray(cats) ? cats : []).map((c) => [String(c.category_id), c.category_name]));
      return (id) => m.get(String(id)) || 'Muut';
    };
    const lc = catName(liveCats);
    const vc = catName(vodCats);
    const sc = catName(seriesCats);
    const arr = (x) => (Array.isArray(x) ? x : []);

    return {
      epgUrls: [this.epgUrl()],
      live: arr(live).map((s) => ({
        id: `${sourceId}:l${s.stream_id}`,
        type: 'live',
        streamId: s.stream_id,
        name: s.name,
        url: this.liveUrl(s.stream_id),
        logo: s.stream_icon || '',
        group: lc(s.category_id),
        epgId: s.epg_channel_id || '',
        epgName: s.name,
        catchup: Number(s.tv_archive) ? 'xc' : '',
        catchupDays: Number(s.tv_archive_duration) || 0,
        num: Number(s.num) || 0,
      })),
      movies: arr(vod).map((s) => ({
        id: `${sourceId}:m${s.stream_id}`,
        type: 'movie',
        streamId: s.stream_id,
        name: s.name,
        url: this.movieUrl(s.stream_id, s.container_extension),
        logo: s.stream_icon || '',
        group: vc(s.category_id),
        rating: Number(s.rating) || null,
        added: Number(s.added) * 1000 || 0,
      })),
      series: arr(series).map((s) => ({
        id: `${sourceId}:s${s.series_id}`,
        type: 'series',
        seriesId: s.series_id,
        name: s.name,
        logo: s.cover || '',
        group: sc(s.category_id),
        plot: s.plot || '',
        rating: Number(s.rating) || null,
        year: s.releaseDate || s.release_date || '',
      })),
    };
  }

  async seriesInfo(seriesId, sourceId) {
    const info = await this.api('get_series_info', { series_id: seriesId });
    const seasons = {};
    for (const [season, eps] of Object.entries(info.episodes || {})) {
      seasons[season] = (eps || []).map((e) => ({
        id: `${sourceId}:e${e.id}`,
        type: 'episode',
        seriesId,
        season: Number(season),
        episode: Number(e.episode_num) || 0,
        name: e.title || `Jakso ${e.episode_num}`,
        url: this.episodeUrl(e.id, e.container_extension),
        plot: e.info?.plot || '',
        duration: e.info?.duration || '',
        logo: e.info?.movie_image || '',
      }));
    }
    return {
      plot: info.info?.plot || '',
      cast: info.info?.cast || '',
      genre: info.info?.genre || '',
      cover: info.info?.cover || '',
      seasons,
    };
  }

  async movieInfo(streamId) {
    const info = await this.api('get_vod_info', { vod_id: streamId });
    const i = info.info || {};
    return {
      plot: i.plot || i.description || '',
      cast: i.cast || '',
      director: i.director || '',
      genre: i.genre || '',
      duration: i.duration || '',
      year: i.releasedate || '',
      cover: i.movie_image || i.cover_big || '',
    };
  }

  // Catch-up (timeshift) URL for an Xtream channel with tv_archive.
  timeshiftUrl(streamId, startMs, durationMin) {
    const d = new Date(startMs);
    const p = (n) => String(n).padStart(2, '0');
    const start = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}:${p(d.getHours())}-${p(d.getMinutes())}`;
    return `${this.base}/timeshift/${enc(this.username)}/${enc(this.password)}/${durationMin}/${start}/${streamId}.ts`;
  }
}

function enc(s) {
  return encodeURIComponent(s);
}

module.exports = { XtreamClient, normalizeServer };
