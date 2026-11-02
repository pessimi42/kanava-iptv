'use strict';
/* global window, document, Hls, mpegts */

// Player engine: picks hls.js for HLS, mpegts.js for MPEG-TS live streams and
// the native <video> element for progressive files (mp4/webm/mkv).
window.Player = class Player {
  constructor({ api, onProgress, onEnded, onExit }) {
    const { $, ICON } = window.U;
    this.api = api;
    this.onProgress = onProgress;
    this.onEnded = onEnded;
    this.onExit = onExit;
    this.root = $('#player');
    this.video = $('#video');
    this.el = {
      title: $('#pTitle'), center: $('#pCenter'), seek: $('#pSeek'), play: $('#pPlay'), time: $('#pTime'),
      mute: $('#pMute'), vol: $('#pVol'), full: $('#pFull'), theater: $('#pTheater'), ext: $('#pExternal'),
      close: $('#pClose'), audio: $('#pAudio'),
    };
    this.el.play.innerHTML = ICON.pause;
    this.el.mute.innerHTML = ICON.vol;
    this.el.full.innerHTML = ICON.full;
    this.el.theater.innerHTML = ICON.theater;
    this.el.ext.innerHTML = ICON.ext;
    this.el.close.innerHTML = ICON.close;

    this.engine = null;
    this.current = null;
    this.slot = null;
    this.retries = 0;
    this.seeking = false;
    this.lastProgressSave = 0;

    this._bindUi();
    this._bindVideo();
    new ResizeObserver(() => this.layout()).observe(document.body);
    window.addEventListener('resize', () => this.layout());
  }

  // --- layout -------------------------------------------------------------
  dock(slotEl) {
    this.slot = slotEl;
    if (slotEl && !this.slotObserver) {
      this.slotObserver = new ResizeObserver(() => this.layout());
    }
    if (slotEl) this.slotObserver.observe(slotEl);
    this.layout();
  }

  setTheater(on) {
    this.root.classList.toggle('theater', on);
    this.layout();
  }

  get isTheater() {
    return this.root.classList.contains('theater');
  }

  layout() {
    if (this.isTheater || document.fullscreenElement === this.root) return;
    const slot = this.slot;
    if (!this.current || !slot || !slot.offsetParent) {
      this.root.classList.add('hidden');
      return;
    }
    const r = slot.getBoundingClientRect();
    Object.assign(this.root.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    this.root.classList.remove('hidden');
  }

  // --- playback -----------------------------------------------------------
  async play(item, { url, startAt = 0, theater = false, title } = {}) {
    this.stop(true);
    this.current = { item, url: url || item.url, title: title || item.name, live: item.type === 'live' && !url, startAt };
    this.retries = 0;
    this.root.classList.toggle('live', this.current.live);
    this.el.title.textContent = this.current.title;
    this.root.classList.remove('hidden');
    if (theater) this.setTheater(true);
    this.layout();
    this.showSpinner();
    try {
      await this.api.setPlayHeaders(item);
    } catch {
      /* non-fatal */
    }
    this._attach();
  }

  _kind(url) {
    const p = url.toLowerCase().split('?')[0];
    if (/\.m3u8$/.test(p) || /\/hls\//.test(p) || /type=m3u8|output=m3u8/.test(url)) return 'hls';
    if (/\.(mp4|m4v|webm|mkv|mov|ogv|mp3|aac)$/.test(p)) return 'native';
    if (/\.ts$/.test(p) || this.current.live) return 'mpegts';
    return 'native';
  }

  _attach() {
    const { url, startAt } = this.current;
    const v = this.video;
    const kind = this._kind(url);
    this.current.kind = kind;
    this._populateAudio([]);

    if (kind === 'hls' && window.Hls && Hls.isSupported()) {
      const hls = new Hls({ maxBufferLength: 30, backBufferLength: 60, enableWorker: true, lowLatencyMode: false, startPosition: startAt || -1 });
      this.engine = { type: 'hls', obj: hls };
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        v.play().catch(() => {});
        this._populateAudio(hls.audioTracks.map((t, i) => ({ id: i, label: t.name || t.lang || `Raita ${i + 1}` })), hls.audioTrack);
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => this._populateAudio(hls.audioTracks.map((t, i) => ({ id: i, label: t.name || t.lang || `Raita ${i + 1}` })), hls.audioTrack));
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && this.retries++ < 2) return hls.recoverMediaError();
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && this.current.live && this.retries++ < 3) {
          return setTimeout(() => hls.startLoad(), 1500 * this.retries);
        }
        this.fail(`Toisto epäonnistui (${data.details || data.type})`);
      });
      hls.loadSource(url);
      hls.attachMedia(v);
      return;
    }

    if (kind === 'mpegts' && window.mpegts && mpegts.getFeatureList().mseLivePlayback) {
      const p = mpegts.createPlayer(
        { type: 'mpegts', isLive: this.current.live, url },
        { enableWorker: true, lazyLoad: false, liveBufferLatencyChasing: true, liveBufferLatencyMaxLatency: 6, liveBufferLatencyMinRemain: 1.5, enableStashBuffer: true, stashInitialSize: 384 * 1024 },
      );
      this.engine = { type: 'mpegts', obj: p };
      p.on(mpegts.Events.ERROR, (type, detail) => {
        if (this.current?.live && this.retries++ < 3) {
          this.showSpinner();
          return setTimeout(() => this._reattach(), 1500 * this.retries);
        }
        // Many Xtream servers also serve HLS for the same stream.
        if (/\.ts(\?|$)/.test(url) && !this.current.triedHls) {
          this.current.triedHls = true;
          this.current.url = url.replace(/\.ts(\?|$)/, '.m3u8$1');
          return this._reattach();
        }
        this.fail(`Toisto epäonnistui (${type}: ${detail})`);
      });
      p.attachMediaElement(v);
      p.load();
      p.play()?.catch?.(() => {});
      return;
    }

    // Native (progressive) playback
    this.engine = { type: 'native' };
    v.src = url;
    if (startAt) v.currentTime = startAt;
    v.play().catch(() => {});
  }

  _reattach() {
    this._destroyEngine();
    this._attach();
  }

  _destroyEngine() {
    const e = this.engine;
    this.engine = null;
    try {
      if (e?.type === 'hls') e.obj.destroy();
      if (e?.type === 'mpegts') {
        e.obj.pause();
        e.obj.unload();
        e.obj.detachMediaElement();
        e.obj.destroy();
      }
    } catch {
      /* ignore */
    }
    this.video.removeAttribute('src');
    this.video.load();
  }

  stop(keepVisible) {
    this._saveProgress(true);
    this._destroyEngine();
    this.clearMsg();
    if (!keepVisible) {
      this.current = null;
      this.root.classList.add('hidden');
      if (this.isTheater) this.setTheater(false);
    }
  }

  exit() {
    if (document.fullscreenElement) document.exitFullscreen();
    const wasLive = this.current?.live;
    if (this.isTheater && wasLive && this.slot?.offsetParent) {
      this.setTheater(false);
      return;
    }
    this.stop(false);
    this.onExit?.();
  }

  togglePlay() {
    const v = this.video;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }

  seekBy(sec) {
    if (!this.current || this.current.live) return;
    this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, this.video.currentTime + sec));
    this.poke();
  }

  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else this.root.requestFullscreen().catch(() => {});
  }

  // --- messages -------------------------------------------------------------
  showSpinner() {
    this.el.center.innerHTML = '<div class="spinner"></div>';
  }
  clearMsg() {
    this.el.center.innerHTML = '';
    this.root.classList.remove('has-msg');
  }
  fail(msg) {
    const { esc } = window.U;
    this._destroyEngine();
    this.root.classList.add('has-msg');
    this.el.center.innerHTML = `<div class="p-msg"><b>${esc(msg)}</b><div class="muted" style="margin-top:6px">Lähde voi olla pois päältä, vaatia eri User-Agentin tai käyttää koodekkia, jota sisäinen soitin ei tue (esim. AC3/HEVC MKV:ssä).</div><div class="actions"><button class="btn" data-act="retry">Yritä uudelleen</button><button class="btn primary" data-act="ext">Avaa ulkoisessa soittimessa</button></div></div>`;
    this.el.center.querySelector('[data-act=retry]').onclick = () => {
      this.clearMsg();
      this.retries = 0;
      this.showSpinner();
      this._attach();
    };
    this.el.center.querySelector('[data-act=ext]').onclick = () => this.openExternal();
  }

  async openExternal() {
    if (!this.current) return;
    try {
      await this.api.openExternal(this.current.url, this.current.title);
      this.video.pause();
    } catch (e) {
      window.U.toast(e.message, true);
    }
  }

  // --- UI wiring --------------------------------------------------------------
  poke() {
    this.root.classList.add('show-ui');
    clearTimeout(this._uiTimer);
    this._uiTimer = setTimeout(() => this.root.classList.remove('show-ui'), 2600);
  }

  _populateAudio(tracks, current) {
    const sel = this.el.audio;
    sel.classList.toggle('hidden', tracks.length < 2);
    sel.innerHTML = tracks.map((t) => `<option value="${t.id}" ${t.id === current ? 'selected' : ''}>${window.U.esc(t.label)}</option>`).join('');
  }

  _bindUi() {
    const { el } = this;
    this.root.addEventListener('mousemove', () => this.poke());
    this.root.addEventListener('dblclick', (e) => {
      if (!e.target.closest('.p-bottom, .p-top, .p-msg')) this.toggleFullscreen();
    });
    this.video.addEventListener('click', () => this.togglePlay());
    el.play.onclick = () => this.togglePlay();
    el.full.onclick = () => this.toggleFullscreen();
    el.theater.onclick = () => this.setTheater(!this.isTheater);
    el.ext.onclick = () => this.openExternal();
    el.close.onclick = () => this.exit();
    el.mute.onclick = () => {
      this.video.muted = !this.video.muted;
    };
    el.vol.oninput = () => {
      this.video.volume = +el.vol.value;
      this.video.muted = false;
    };
    el.audio.onchange = () => {
      if (this.engine?.type === 'hls') this.engine.obj.audioTrack = +el.audio.value;
    };
    el.seek.addEventListener('input', () => {
      this.seeking = true;
      const d = this.video.duration;
      if (Number.isFinite(d)) el.time.textContent = `${window.U.dur((el.seek.value / 1000) * d)} / ${window.U.dur(d)}`;
    });
    el.seek.addEventListener('change', () => {
      const d = this.video.duration;
      if (Number.isFinite(d)) this.video.currentTime = (el.seek.value / 1000) * d;
      this.seeking = false;
    });
    document.addEventListener('fullscreenchange', () => setTimeout(() => this.layout(), 50));
    try {
      const vol = parseFloat(localStorage.getItem('kanava.vol'));
      if (Number.isFinite(vol)) this.video.volume = el.vol.value = vol;
    } catch {
      /* ignore */
    }
  }

  _bindVideo() {
    const v = this.video;
    const { ICON, dur } = window.U;
    v.addEventListener('playing', () => {
      this.clearMsg();
      this.retries = 0;
    });
    v.addEventListener('waiting', () => this.current && this.showSpinner());
    v.addEventListener('canplay', () => this.el.center.querySelector('.spinner') && this.clearMsg());
    v.addEventListener('play', () => {
      this.el.play.innerHTML = ICON.pause;
      this.root.classList.remove('paused');
    });
    v.addEventListener('pause', () => {
      this.el.play.innerHTML = ICON.play;
      this.root.classList.add('paused');
      this._saveProgress(true);
    });
    v.addEventListener('volumechange', () => {
      this.el.mute.innerHTML = v.muted || v.volume === 0 ? ICON.mute : ICON.vol;
      try {
        localStorage.setItem('kanava.vol', String(v.volume));
      } catch {
        /* ignore */
      }
    });
    v.addEventListener('loadedmetadata', () => {
      if (this.engine?.type === 'native' && v.audioTracks && v.audioTracks.length > 1) {
        const tracks = Array.from(v.audioTracks).map((t, i) => ({ id: i, label: t.label || t.language || `Raita ${i + 1}` }));
        this._populateAudio(tracks, 0);
      }
    });
    v.addEventListener('timeupdate', () => {
      if (!this.current) return;
      const d = v.duration;
      if (!this.current.live && Number.isFinite(d) && d > 0) {
        if (!this.seeking) {
          this.el.seek.value = Math.round((v.currentTime / d) * 1000);
          this.el.time.textContent = `${dur(v.currentTime)} / ${dur(d)}`;
        }
      } else {
        this.el.time.textContent = '';
      }
      this._saveProgress(false);
    });
    v.addEventListener('ended', () => {
      this._saveProgress(true);
      if (!this.current?.live) this.onEnded?.(this.current);
    });
    v.addEventListener('error', () => {
      if (this.engine?.type === 'native' && this.current) {
        const code = v.error?.code;
        this.fail(code === 4 ? 'Tiedostomuotoa tai koodekkia ei tueta' : 'Toisto epäonnistui');
      }
    });
  }

  _saveProgress(force) {
    const c = this.current;
    if (!c || c.live || c.kind === undefined) return;
    const now = Date.now();
    if (!force && now - this.lastProgressSave < 10000) return;
    const d = this.video.duration;
    const pos = this.video.currentTime;
    if (!Number.isFinite(d) || d < 60 || pos < 5) return;
    this.lastProgressSave = now;
    this.onProgress?.(c.item, pos, d);
  }
};
