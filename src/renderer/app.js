'use strict';
/* global window, document, VList, Player, IntersectionObserver */

(() => {
  const api = window.kanava;
  const { $, $$, esc, h, hm, dur, dayLabel, norm, logoHtml, debounce, toast, ADULT_RE } = window.U;

  const EPG_BACK = 6 * 3600e3;
  const EPG_AHEAD = 26 * 3600e3;
  const PAGE = 240;

  const S = {
    st: null, // persisted state from main
    source: null,
    lib: null,
    byId: new Map(),
    unlocked: false,
    section: 'live',
    epg: new Map(), // channelId -> programmes
    epgWindow: [0, 0],
    epgInfo: null,
    live: { group: null, search: '', items: [], playing: null },
    guide: { group: null },
    movies: { group: null, search: '', sort: 'default', shown: PAGE },
    series: { group: null, search: '', sort: 'default', shown: PAGE },
  };

  // ---------------------------------------------------------------------
  // Player
  const player = new Player({
    api,
    onProgress: (item, pos, d) => saveProgress(item, pos, d),
    onEnded: (cur) => playNextEpisode(cur),
    onExit: () => {
      S.live.playing = null;
      liveList?.refresh();
    },
  });

  // ---------------------------------------------------------------------
  // Helpers

  const snapshot = (item) => {
    const { url, ...rest } = item; // never persist stream URLs (they contain credentials)
    return { ...rest, sourceId: S.source?.id };
  };
  const withSource = (item) => ({ ...item, sourceId: S.source?.id });

  function lockKey(type, group) {
    return `${type}:${group}`;
  }
  function isLocked(type, group) {
    const p = S.st.parental;
    return p.lockedGroups.includes(lockKey(type, group)) || (p.autoLockAdult && ADULT_RE.test(group || ''));
  }
  function visibleItems(type, items) {
    if (S.unlocked) return items;
    return items.filter((i) => !isLocked(type, i.group));
  }

  function groupsOf(type, items) {
    const counts = new Map();
    for (const i of items) counts.set(i.group, (counts.get(i.group) || 0) + 1);
    return Array.from(counts, ([name, n]) => ({ name, n, locked: isLocked(type, name) })).filter((g) => S.unlocked || !g.locked);
  }

  function filterSearch(items, q) {
    if (!q) return items;
    const nq = norm(q);
    return items.filter((i) => norm(i.name).includes(nq));
  }

  function isFav(id) {
    return Boolean(S.st.favorites[id]);
  }
  async function toggleFav(item) {
    const fav = { ...S.st.favorites };
    if (fav[item.id]) delete fav[item.id];
    else fav[item.id] = { ...snapshot(item), addedAt: Date.now() };
    S.st.favorites = fav;
    await api.setUser('favorites', fav);
    toast(fav[item.id] ? 'Lisätty suosikkeihin' : 'Poistettu suosikeista');
    return Boolean(fav[item.id]);
  }

  function saveProgress(item, pos, d) {
    if (!item?.id || item.type === 'catchup') return;
    const prog = { ...S.st.progress };
    if (pos / d > 0.95) {
      prog[item.id] = { pos: 0, dur: d, done: true, updated: Date.now(), item: snapshot(item) };
    } else {
      prog[item.id] = { pos, dur: d, updated: Date.now(), item: snapshot(item) };
    }
    // Keep the 200 most recent entries
    const entries = Object.entries(prog).sort((a, b) => b[1].updated - a[1].updated).slice(0, 200);
    S.st.progress = Object.fromEntries(entries);
    api.setUser('progress', S.st.progress).catch(() => {});
  }

  function nowProg(list, t = Date.now()) {
    if (!list) return [null, null];
    const i = list.findIndex((p) => p.start <= t && p.stop > t);
    if (i === -1) return [null, list.find((p) => p.start > t) || null];
    return [list[i], list[i + 1] || null];
  }

  // ---------------------------------------------------------------------
  // Modal / prompts

  function openModal(html, { small = false } = {}) {
    const card = $('#modalCard');
    card.className = 'modal-card' + (small ? ' small' : '');
    card.innerHTML = `<button class="icon modal-close" data-close>${window.U.ICON.close}</button>` + html;
    $('#modal').classList.remove('hidden');
    card.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeModal));
    return card;
  }
  function closeModal() {
    $('#modal').classList.add('hidden');
    $('#modalCard').innerHTML = '';
  }
  $('#modal').addEventListener('mousedown', (e) => {
    if (e.target.id === 'modal') closeModal();
  });

  function askPin(title = 'Syötä PIN') {
    return new Promise((resolve) => {
      const card = openModal(
        `<h2>${esc(title)}</h2><p class="muted">Lapsilukon PIN-koodi</p>
         <div class="form"><input type="password" inputmode="numeric" maxlength="8" class="pin-input" id="pinIn" autofocus />
         <div class="error" id="pinErr"></div>
         <div class="actions"><button class="btn primary" id="pinOk">OK</button><button class="btn ghost" data-close>Peruuta</button></div></div>`,
        { small: true },
      );
      const input = card.querySelector('#pinIn');
      input.focus();
      const submit = async () => {
        if (await api.checkPin(input.value)) {
          const v = input.value;
          closeModal();
          resolve(v);
        } else {
          card.querySelector('#pinErr').textContent = 'Väärä PIN';
          input.select();
        }
      };
      card.querySelector('#pinOk').onclick = submit;
      input.onkeydown = (e) => e.key === 'Enter' && submit();
      card.querySelector('[data-close]').addEventListener('click', () => resolve(null));
    });
  }

  async function requireUnlock() {
    if (S.unlocked) return true;
    if (S.st.parental.hasPin) {
      const pin = await askPin('Avaa lukitut ryhmät');
      if (pin == null) return false;
    }
    S.unlocked = true;
    updateLockButton();
    rerenderAll();
    return true;
  }

  function updateLockButton() {
    const b = $('#lockToggle');
    b.classList.toggle('unlocked', S.unlocked);
    b.querySelector('span').textContent = S.unlocked ? 'Lukitut näkyvissä' : 'Lukittu';
  }
  $('#lockToggle').onclick = async () => {
    if (S.unlocked) {
      S.unlocked = false;
      updateLockButton();
      rerenderAll();
    } else {
      await requireUnlock();
    }
  };

  // ---------------------------------------------------------------------
  // Navigation

  function setSection(sec) {
    S.section = sec;
    $$('#sidebar [data-section]').forEach((b) => b.classList.toggle('active', b.dataset.section === sec));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${sec}`));
    if (!S.source && sec !== 'settings') return showEmpty();
    $('#empty').classList.add('hidden');
    if (player.current && !player.isTheater) {
      if (sec === 'live') player.dock($('#livePlayerSlot'));
      else {
        // Docked live playback stops when leaving the Live view.
        player.stop(false);
        S.live.playing = null;
      }
    }
    player.layout();
    const r = { live: renderLive, guide: renderGuide, movies: () => renderVod('movies'), series: () => renderVod('series'), favorites: renderFavorites, continue: renderContinue, settings: renderSettings }[sec];
    r?.();
    S.st.ui = { ...S.st.ui, section: sec };
    api.setUser('ui', S.st.ui).catch(() => {});
  }
  $$('#sidebar [data-section]').forEach((b) => (b.onclick = () => setSection(b.dataset.section)));

  function showEmpty(html) {
    const el = $('#empty');
    el.innerHTML =
      html ||
      `<div><h2>Tervetuloa Kanavaan</h2><p>Lisää ensin soittolista: M3U-osoite, M3U-tiedosto tai Xtream-tunnukset.</p><p class="muted">Kanava on pelkkä soitin — se ei sisällä kanavia tai sisältöä.</p><button class="btn primary" id="emptyAdd">Lisää soittolista</button></div>`;
    el.classList.remove('hidden');
    const b = el.querySelector('#emptyAdd');
    if (b) b.onclick = () => editSource();
  }

  function rerenderAll() {
    if (!S.lib) return;
    setSection(S.section);
  }

  // ---------------------------------------------------------------------
  // Sources

  function renderSourceSelect() {
    const sel = $('#sourceSelect');
    sel.innerHTML = S.st.sources.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('') || '<option>Ei soittolistoja</option>';
    sel.value = S.st.activeSourceId || '';
    sel.disabled = S.st.sources.length < 2;
  }
  $('#sourceSelect').onchange = async (e) => {
    await api.setActiveSource(e.target.value);
    S.st.activeSourceId = e.target.value;
    await loadSource(e.target.value);
  };

  async function loadSource(id, force = false) {
    const src = S.st.sources.find((s) => s.id === id);
    player.stop(false);
    S.source = src || null;
    S.lib = null;
    S.byId.clear();
    S.epg.clear();
    S.epgInfo = null;
    if (!src) {
      showEmpty();
      return;
    }
    showEmpty(`<div><div class="spinner" style="margin:0 auto 16px"></div><h2>Ladataan ${esc(src.name)}…</h2><p class="muted">Suuret soittolistat voivat kestää hetken.</p></div>`);
    try {
      S.lib = await api.loadLibrary(id, force);
    } catch (e) {
      showEmpty(`<div><h2>Soittolistan lataus epäonnistui</h2><p class="error">${esc(e.message)}</p><div class="actions" style="justify-content:center"><button class="btn primary" id="retryLoad">Yritä uudelleen</button><button class="btn" id="goSettings">Asetukset</button></div></div>`);
      $('#retryLoad').onclick = () => loadSource(id, true);
      $('#goSettings').onclick = () => setSection('settings');
      return;
    }
    for (const list of [S.lib.live, S.lib.movies, S.lib.series]) for (const i of list) S.byId.set(i.id, i);
    S.live.group = S.movies.group = S.series.group = S.guide.group = null;
    $('#empty').classList.add('hidden');
    let sec = S.st.ui.section || 'live';
    if (sec === 'live' && !S.lib.live.length && S.lib.movies.length) sec = 'movies';
    setSection(sec);
    loadEpg(force);
  }

  async function loadEpg(force) {
    if (!S.source) return;
    try {
      S.epgInfo = await api.loadEpg(S.source.id, force);
      S.epg.clear();
      if (S.section === 'live') fetchEpgVisible();
      if (S.section === 'guide') renderGuide();
      if (S.section === 'settings') renderSettings();
    } catch (e) {
      toast('EPG: ' + e.message, true);
    }
  }

  async function ensureEpg(channels) {
    if (!S.epgInfo || !S.epgInfo.programmes) return false;
    const now = Date.now();
    // Refresh the window every hour
    if (now - S.epgWindow[0] > EPG_BACK + 3600e3) {
      S.epg.clear();
      S.epgWindow = [now - EPG_BACK, now + EPG_AHEAD];
    }
    const missing = channels.filter((c) => c && !S.epg.has(c.id));
    if (!missing.length) return false;
    const res = await api.epgFor(
      S.source.id,
      missing.map((c) => ({ id: c.id, epgId: c.epgId, epgName: c.epgName, name: c.name })),
      S.epgWindow[0],
      S.epgWindow[1],
    );
    for (const c of missing) S.epg.set(c.id, res[c.id] || null);
    return true;
  }

  function editSource(src) {
    const isNew = !src;
    src = src || { type: 'm3u', name: '', url: '' };
    let mode = src.type === 'xtream' ? 'xtream' : src.filePath ? 'file' : 'url';
    const card = openModal(`<h2>${isNew ? 'Lisää soittolista' : 'Muokkaa soittolistaa'}</h2>
      <p class="muted">Kanava toistaa vain lähteitä, jotka lisäät itse.</p>
      <div class="form" id="srcForm">
        <div class="tabs" id="srcTabs"><button data-m="url">M3U-osoite</button><button data-m="file">M3U-tiedosto</button><button data-m="xtream">Xtream</button></div>
        <label>Nimi<input name="name" value="${esc(src.name)}" placeholder="Esim. Kotisoittolista" /></label>
        <label data-for="url">Soittolistan URL<input name="url" value="${esc(src.url || '')}" placeholder="http://…/playlist.m3u" /></label>
        <label data-for="file">Tiedosto<div style="display:flex;gap:8px"><input name="filePath" value="${esc(src.filePath || '')}" readonly style="flex:1" /><button class="btn" id="pickFile" type="button">Selaa…</button></div></label>
        <label data-for="xtream">Palvelin<input name="server" value="${esc(src.server || '')}" placeholder="http://palvelin:8080" /></label>
        <div class="row2" data-for="xtream">
          <label>Käyttäjätunnus<input name="username" value="${esc(src.username || '')}" /></label>
          <label>Salasana<input name="password" type="password" placeholder="${src.hasPassword ? '(tallennettu – jätä tyhjäksi)' : ''}" /></label>
        </div>
        <details><summary class="muted" style="cursor:pointer">Lisäasetukset</summary>
          <div class="form" style="margin-top:10px">
            <label>EPG-osoite (XMLTV, valinnainen – pilkulla erotettuna useampi)<input name="epgUrl" value="${esc(src.epgUrl || '')}" placeholder="Käytetään soittolistan omaa, jos tyhjä" /></label>
            <label>User-Agent<input name="userAgent" value="${esc(src.userAgent || '')}" placeholder="Oletus: VLC/3.0.20 LibVLC/3.0.20" /></label>
            <label data-for="xtream">Live-streamien muoto<select name="outputFormat"><option value="auto">Automaattinen</option><option value="m3u8">HLS (m3u8)</option><option value="ts">MPEG-TS (ts)</option></select></label>
          </div>
        </details>
        <div class="error" id="srcErr"></div>
        <div class="actions"><button class="btn primary" id="srcSave">Tallenna ja testaa</button><button class="btn ghost" data-close>Peruuta</button></div>
      </div>`);
    const f = (n) => card.querySelector(`[name=${n}]`);
    f('outputFormat').value = src.outputFormat || 'auto';
    const applyMode = () => {
      card.querySelectorAll('#srcTabs button').forEach((b) => b.classList.toggle('active', b.dataset.m === mode));
      card.querySelectorAll('[data-for]').forEach((el) => el.classList.toggle('hidden', el.dataset.for !== mode));
    };
    card.querySelectorAll('#srcTabs button').forEach((b) => (b.onclick = () => ((mode = b.dataset.m), applyMode())));
    applyMode();
    card.querySelector('#pickFile').onclick = async () => {
      const p = await api.pickPlaylistFile();
      if (p) {
        f('filePath').value = p;
        if (!f('name').value) f('name').value = p.split(/[\\/]/).pop().replace(/\.\w+$/, '');
      }
    };
    card.querySelector('#srcSave').onclick = async (e) => {
      const btn = e.currentTarget;
      const err = card.querySelector('#srcErr');
      err.textContent = '';
      const payload = {
        id: src.id,
        name: f('name').value,
        type: mode === 'xtream' ? 'xtream' : 'm3u',
        url: mode === 'url' ? f('url').value : '',
        filePath: mode === 'file' ? f('filePath').value : '',
        server: mode === 'xtream' ? f('server').value : '',
        username: mode === 'xtream' ? f('username').value : '',
        password: mode === 'xtream' ? f('password').value : '',
        epgUrl: f('epgUrl').value,
        userAgent: f('userAgent').value,
        outputFormat: f('outputFormat').value,
      };
      if (mode === 'url' && !/^https?:\/\//i.test(payload.url.trim())) return (err.textContent = 'Anna kelvollinen http(s)-osoite');
      if (mode === 'file' && !payload.filePath) return (err.textContent = 'Valitse tiedosto');
      if (mode === 'xtream' && (!payload.server || !payload.username || (!payload.password && !src.hasPassword))) return (err.textContent = 'Täytä palvelin, käyttäjätunnus ja salasana');
      btn.disabled = true;
      btn.textContent = 'Testataan…';
      try {
        const saved = await api.saveSource(payload);
        S.st = await api.getState();
        closeModal();
        renderSourceSelect();
        toast('Soittolista tallennettu');
        if (isNew || saved.id === S.st.activeSourceId) {
          await api.setActiveSource(saved.id);
          S.st.activeSourceId = saved.id;
          renderSourceSelect();
          await loadSource(saved.id, true);
        } else if (S.section === 'settings') renderSettings();
      } catch (ex) {
        err.textContent = ex.message;
        btn.disabled = false;
        btn.textContent = 'Tallenna ja testaa';
      }
    };
  }

  // ---------------------------------------------------------------------
  // Live TV

  function renderGroupList(container, type, groups, active, onPick, extra = []) {
    const all = [...extra, ...groups];
    container.innerHTML = all
      .map(
        (g) =>
          `<div class="group-item ${g.name === active ? 'active' : ''} ${g.locked ? 'locked' : ''}" data-g="${esc(g.name)}"><span class="name">${esc(g.label || g.name)}</span><span class="n">${g.n}</span></div>`,
      )
      .join('');
    container.onclick = (e) => {
      const el = e.target.closest('[data-g]');
      if (el) onPick(el.dataset.g);
    };
  }

  const ALL = '\u0000all';
  const FAVS = '\u0000fav';

  function liveItemsFor(group) {
    const vis = visibleItems('live', S.lib.live);
    if (group === FAVS) return vis.filter((i) => isFav(i.id));
    if (group === ALL || group == null) return vis;
    return vis.filter((i) => i.group === group);
  }

  const liveList = new VList($('#liveList'), {
    rowHeight: 56,
    render: (ch, i) => {
      const [now] = nowProg(S.epg.get(ch.id));
      let progress = '';
      if (now) {
        const pct = Math.min(100, ((Date.now() - now.start) / (now.stop - now.start)) * 100);
        progress = `<div class="ch-now">${esc(hm(now.start))} ${esc(now.title)}</div><div class="ch-prog"><i style="width:${pct.toFixed(1)}%"></i></div>`;
      } else {
        progress = `<div class="ch-now">${esc(ch.group)}</div>`;
      }
      return `<div class="ch-row ${S.live.playing === ch.id ? 'playing' : ''}"><span class="ch-num">${ch.num || i + 1}</span>${logoHtml(ch)}<div class="ch-text"><div class="ch-name">${isFav(ch.id) ? '<span class="fav-star">★</span> ' : ''}${esc(ch.name)}</div>${progress}</div></div>`;
    },
    onClick: (ch) => playLive(ch),
  });
  $('#liveList').addEventListener('scroll', debounce(() => fetchEpgVisible(), 120));

  const fetchEpgVisible = debounce(async () => {
    if (!S.lib || S.section !== 'live') return;
    const [a, b] = liveList.visible || [0, 30];
    if (await ensureEpg(liveList.items.slice(a, b + 10))) liveList.refresh();
  }, 60);

  function renderLive() {
    if (!S.lib) return;
    const groups = groupsOf('live', S.lib.live);
    if (S.live.group == null) S.live.group = S.st.ui.liveGroup && groups.some((g) => g.name === S.st.ui.liveGroup) ? S.st.ui.liveGroup : ALL;
    const favCount = visibleItems('live', S.lib.live).filter((i) => isFav(i.id)).length;
    renderGroupList($('#liveGroups'), 'live', groups, S.live.group, (g) => {
      S.live.group = g;
      S.st.ui.liveGroup = g;
      api.setUser('ui', S.st.ui).catch(() => {});
      renderLive();
    }, [{ name: ALL, label: 'Kaikki kanavat', n: visibleItems('live', S.lib.live).length }, ...(favCount ? [{ name: FAVS, label: '★ Suosikit', n: favCount }] : [])]);
    const items = filterSearch(liveItemsFor(S.live.group), S.live.search);
    const same = liveList.items.length === items.length && liveList.items[0] === items[0];
    liveList.setItems(items, { keepScroll: same });
    S.live.items = items;
    player.dock($('#livePlayerSlot'));
    if (!S.lib.live.length) $('#liveInfo').innerHTML = '<p class="muted">Tässä soittolistassa ei ole live-kanavia.</p>';
    else if (!S.live.playing) $('#liveInfo').innerHTML = `<p class="muted">${items.length} kanavaa. Valitse kanava listasta. Vaihda kanavaa nuolinäppäimillä ↑ ↓.</p>`;
    fetchEpgVisible();
  }
  $('#liveSearch').addEventListener('input', debounce((e) => {
    S.live.search = e.target.value;
    renderLive();
  }, 150));

  async function playLive(ch, { theater = false } = {}) {
    if (isLocked('live', ch.group) && !(await requireUnlock())) return;
    S.live.playing = ch.id;
    liveList.refresh();
    if (S.section === 'live') player.dock($('#livePlayerSlot'));
    player.play(withSource(ch), { theater });
    const recent = [ch.id, ...S.st.recent.filter((x) => x !== ch.id)].slice(0, 30);
    S.st.recent = recent;
    api.setUser('recent', recent).catch(() => {});
    await ensureEpg([ch]);
    renderLiveInfo(ch);
  }

  function renderLiveInfo(ch) {
    const list = S.epg.get(ch.id) || [];
    const now = Date.now();
    const canCatchup = Boolean(ch.catchup);
    const catchFrom = now - (ch.catchupDays || 1) * 86400e3;
    const past = list.filter((p) => p.stop <= now && p.start >= catchFrom).slice(-6);
    const upcoming = list.filter((p) => p.stop > now).slice(0, 10);
    const lines = [...(canCatchup ? past : []), ...upcoming]
      .map((p) => {
        const cls = p.start <= now && p.stop > now ? 'now' : p.stop <= now ? 'past' : '';
        const catchBtn = cls === 'past' ? `<span class="catch" data-start="${p.start}" data-stop="${p.stop}">▶ Katso</span>` : '';
        return `<div class="prog-line ${cls}"><div class="t">${hm(p.start)}–${hm(p.stop)}</div><div><b>${esc(p.title)}</b>${catchBtn}${p.desc && cls === 'now' ? `<div class="d">${esc(p.desc)}</div>` : ''}</div></div>`;
      })
      .join('');
    const el = $('#liveInfo');
    el.innerHTML = `<h2>${esc(ch.name)}</h2><div class="meta">${esc(ch.group)}${canCatchup ? ` · Catch-up ${ch.catchupDays || ''} pv` : ''}</div>
      <div class="actions">
        <button class="btn" id="liFav">${isFav(ch.id) ? '★ Suosikki' : '☆ Lisää suosikiksi'}</button>
        <button class="btn" id="liTheater">Teatteritila</button>
        <button class="btn ghost" id="liExt">Ulkoinen soitin</button>
      </div>
      ${lines || `<p class="muted">${S.epgInfo?.programmes ? 'Ei ohjelmatietoja tälle kanavalle.' : 'Ohjelmaopasta ei ole ladattu. Lisää EPG-osoite soittolistan asetuksiin.'}</p>`}`;
    $('#liFav').onclick = async () => {
      await toggleFav(ch);
      renderLiveInfo(ch);
      liveList.refresh();
    };
    $('#liTheater').onclick = () => player.setTheater(true);
    $('#liExt').onclick = () => player.openExternal();
    el.querySelectorAll('.catch').forEach((b) => (b.onclick = () => playCatchup(ch, +b.dataset.start, +b.dataset.stop)));
  }

  async function playCatchup(ch, start, stop) {
    try {
      const url = await api.catchupUrl(S.source.id, ch, start, stop);
      if (!url) return toast('Tämä kanava ei tue catch-upia', true);
      const prog = (S.epg.get(ch.id) || []).find((p) => p.start === start);
      player.play(withSource({ ...ch, type: 'catchup', id: `${ch.id}@${start}` }), { url, title: `${ch.name} – ${prog?.title || hm(start)}`, theater: S.section !== 'live' });
    } catch (e) {
      toast(e.message, true);
    }
  }

  function zap(delta) {
    const items = S.live.items;
    if (!items.length) return;
    let i = items.findIndex((c) => c.id === S.live.playing);
    i = i === -1 ? 0 : (i + delta + items.length) % items.length;
    playLive(items[i], { theater: player.isTheater });
    liveList.scrollToIndex(i);
  }

  // ---------------------------------------------------------------------
  // Guide

  const PX_MIN = 4;
  const ROW_H = 58;
  const CH_W = 200;

  function renderGuide() {
    if (!S.lib) return;
    const groups = groupsOf('live', S.lib.live);
    const sel = $('#guideGroup');
    if (S.guide.group == null) S.guide.group = S.live.group && S.live.group !== ALL ? S.live.group : groups[0]?.name ?? ALL;
    sel.innerHTML =
      `<option value="${ALL}">Kaikki kanavat</option><option value="${FAVS}">★ Suosikit</option>` +
      groups.map((g) => `<option value="${esc(g.name)}">${esc(g.name)} (${g.n})</option>`).join('');
    sel.value = S.guide.group;
    sel.onchange = () => {
      S.guide.group = sel.value;
      renderGuide();
    };

    const guide = $('#guide');
    if (!S.epgInfo || !S.epgInfo.programmes) {
      $('#guideStatus').textContent = S.epgInfo ? 'Ohjelmatietoja ei löytynyt' : 'Ladataan ohjelmaopasta…';
    } else {
      $('#guideStatus').textContent = `${S.epgInfo.programmes.toLocaleString('fi-FI')} ohjelmaa`;
    }

    const channels = liveItemsFor(S.guide.group);
    const t0 = Math.floor((Date.now() - 2 * 3600e3) / 1800e3) * 1800e3;
    const t1 = t0 + 26 * 3600e3;
    const width = CH_W + ((t1 - t0) / 60000) * PX_MIN;
    const x = (t) => CH_W + ((t - t0) / 60000) * PX_MIN;

    let times = '';
    for (let t = t0; t < t1; t += 1800e3) times += `<div class="g-time" style="left:${x(t)}px">${hm(t)}</div>`;
    guide.innerHTML = `<div class="g-canvas" style="width:${width}px;height:${34 + channels.length * ROW_H}px">
      <div class="g-times" style="width:${width}px"><div class="g-corner"></div>${times}</div>
      <div class="g-rows"></div><div class="g-nowline" style="left:${x(Date.now())}px;top:34px"></div></div>`;
    const rowsEl = guide.querySelector('.g-rows');

    const drawRows = async () => {
      const top = guide.scrollTop;
      const first = Math.max(0, Math.floor(top / ROW_H) - 3);
      const last = Math.min(channels.length, Math.ceil((top + guide.clientHeight) / ROW_H) + 3);
      const slice = channels.slice(first, last);
      await ensureEpg(slice);
      const viewL = guide.scrollLeft;
      const viewR = viewL + guide.clientWidth;
      const now = Date.now();
      let html = '';
      for (let i = first; i < last; i++) {
        const ch = channels[i];
        const progs = S.epg.get(ch.id);
        let cells = '';
        if (progs && progs.length) {
          for (const p of progs) {
            if (p.stop <= t0 || p.start >= t1) continue;
            const l = Math.max(x(p.start), CH_W);
            const r = Math.min(x(p.stop), width);
            if (r < viewL - 400 || l > viewR + 400) continue;
            const cls = p.start <= now && p.stop > now ? 'now' : p.stop <= now ? (ch.catchup ? 'past catchable' : 'past') : '';
            // Keep the title readable when the block starts under the sticky channel column.
            const hidden = viewL + CH_W - l;
            const shift = hidden > 0 && r - (viewL + CH_W) > 60 ? `padding-left:${hidden + 9}px` : '';
            cells += `<div class="g-prog ${cls}" style="left:${l + 1}px;width:${Math.max(r - l - 2, 2)}px;${shift}" data-ch="${i}" data-start="${p.start}" title="${esc(p.title)}"><div class="gt">${esc(p.title)}</div><div class="gs">${hm(p.start)}–${hm(p.stop)}</div></div>`;
          }
        } else {
          cells = `<div class="g-nodata" style="left:${Math.max(viewL + CH_W, CH_W)}px">Ei ohjelmatietoja</div>`;
        }
        html += `<div class="g-row" style="top:${34 + i * ROW_H}px;width:${width}px"><div class="g-ch" data-ch="${i}">${logoHtml(ch)}<div class="ch-name">${esc(ch.name)}</div></div>${cells}</div>`;
      }
      rowsEl.innerHTML = html;
    };
    const drawSoon = debounce(drawRows, 40);
    guide.onscroll = () => {
      drawSoon();
      const t = t0 + ((guide.scrollLeft + guide.clientWidth / 2 - CH_W) / PX_MIN) * 60000;
      $('#guideDay').textContent = dayLabel(t);
    };
    rowsEl.onclick = (e) => {
      const prog = e.target.closest('.g-prog');
      const chEl = e.target.closest('.g-ch');
      if (chEl) return guidePlay(channels[+chEl.dataset.ch]);
      if (!prog) return;
      const ch = channels[+prog.dataset.ch];
      const p = (S.epg.get(ch.id) || []).find((q) => q.start === +prog.dataset.start);
      if (!p) return;
      const now = Date.now();
      if (p.start <= now && p.stop > now) return guidePlay(ch);
      showProgramme(ch, p);
    };
    $('#guideDay').textContent = dayLabel(Date.now());
    const scrollNow = () => {
      guide.scrollLeft = Math.max(0, x(Date.now()) - CH_W - 120);
    };
    $('#guideNow').onclick = scrollNow;
    scrollNow();
    drawRows();
  }

  function guidePlay(ch) {
    playLive(ch, { theater: true });
  }

  function showProgramme(ch, p) {
    const now = Date.now();
    const past = p.stop <= now;
    const card = openModal(`<h2>${esc(p.title)}</h2>
      <div class="muted">${esc(ch.name)} · ${dayLabel(p.start)} ${hm(p.start)}–${hm(p.stop)}${p.category ? ' · ' + esc(p.category) : ''}</div>
      <p>${esc(p.desc || 'Ei kuvausta.')}</p>
      <div class="actions">${past && ch.catchup ? '<button class="btn primary" id="pgCatch">▶ Katso tallenne</button>' : ''}<button class="btn" id="pgLive">Siirry kanavalle</button></div>`, { small: true });
    card.querySelector('#pgLive').onclick = () => {
      closeModal();
      guidePlay(ch);
    };
    const c = card.querySelector('#pgCatch');
    if (c) c.onclick = () => {
      closeModal();
      playCatchup(ch, p.start, p.stop);
    };
  }

  // ---------------------------------------------------------------------
  // Movies & series

  function vodItems(kind) {
    const st = S[kind];
    const all = visibleItems(kind === 'movies' ? 'movie' : 'series', S.lib[kind]);
    let items = st.group === FAVS ? all.filter((i) => isFav(i.id)) : st.group && st.group !== ALL ? all.filter((i) => i.group === st.group) : all;
    items = filterSearch(items, st.search);
    if (st.sort === 'name') items = [...items].sort((a, b) => a.name.localeCompare(b.name, 'fi'));
    if (st.sort === 'added') items = [...items].sort((a, b) => (b.added || 0) - (a.added || 0));
    if (st.sort === 'rating') items = [...items].sort((a, b) => (b.rating || 0) - (a.rating || 0));
    return items;
  }

  function posterHtml(item) {
    const prog = S.st.progress[item.id];
    const pct = prog && !prog.done && prog.dur ? (prog.pos / prog.dur) * 100 : 0;
    const img = item.logo ? `<img loading="lazy" src="${esc(item.logo)}" alt="" onerror="this.remove()">` : '';
    return `<div class="poster" data-id="${esc(item.id)}"><div class="img">${esc(item.name)}${img}${item.rating ? `<span class="rate">★ ${(+item.rating).toFixed(1)}</span>` : ''}${pct ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}</div><div class="pt">${isFav(item.id) ? '<span class="fav-star">★</span> ' : ''}${esc(item.name)}</div><div class="ps">${esc(item.year || item.group || '')}</div></div>`;
  }

  function renderVod(kind) {
    if (!S.lib) return;
    const type = kind === 'movies' ? 'movie' : 'series';
    const st = S[kind];
    const all = visibleItems(type, S.lib[kind]);
    const groupsEl = $(kind === 'movies' ? '#movieGroups' : '#seriesGroups');
    const gridEl = $(kind === 'movies' ? '#movieGrid' : '#seriesGrid');
    if (!all.length) {
      groupsEl.innerHTML = '';
      gridEl.innerHTML = `<div class="more">${kind === 'movies' ? 'Ei elokuvia tässä soittolistassa.' : 'Sarjat ovat käytettävissä Xtream-lähteillä.'}</div>`;
      return;
    }
    if (st.group == null) st.group = ALL;
    const favN = all.filter((i) => isFav(i.id)).length;
    renderGroupList(groupsEl, type, groupsOf(type, S.lib[kind]), st.group, (g) => {
      st.group = g;
      st.shown = PAGE;
      renderVod(kind);
    }, [{ name: ALL, label: 'Kaikki', n: all.length }, ...(favN ? [{ name: FAVS, label: '★ Suosikit', n: favN }] : [])]);

    const items = vodItems(kind);
    gridEl.innerHTML = items.slice(0, st.shown).map(posterHtml).join('') + (items.length > st.shown ? `<div class="more" id="${kind}More">Ladataan lisää… (${items.length - st.shown})</div>` : items.length ? '' : '<div class="more">Ei tuloksia.</div>');
    if (items.length > st.shown) {
      const io = new IntersectionObserver((ents) => {
        if (ents.some((e) => e.isIntersecting)) {
          io.disconnect();
          const prev = gridEl.scrollTop;
          st.shown += PAGE;
          renderVod(kind);
          gridEl.scrollTop = prev;
        }
      }, { root: gridEl, rootMargin: '600px' });
      io.observe($(`#${kind}More`));
    }
    gridEl.onclick = (e) => {
      const p = e.target.closest('.poster');
      if (!p) return;
      const item = S.byId.get(p.dataset.id);
      if (item) (kind === 'movies' ? openMovie : openSeries)(item);
    };
    const search = $(kind === 'movies' ? '#movieSearch' : '#seriesSearch');
    search.value = st.search;
    search.oninput = debounce(() => {
      st.search = search.value;
      st.shown = PAGE;
      renderVod(kind);
    }, 200);
    const sort = $(kind === 'movies' ? '#movieSort' : '#seriesSort');
    sort.value = st.sort;
    sort.onchange = () => {
      st.sort = sort.value;
      renderVod(kind);
    };
  }

  async function openMovie(item) {
    if (isLocked('movie', item.group) && !(await requireUnlock())) return;
    const prog = S.st.progress[item.id];
    const resume = prog && !prog.done && prog.pos > 30;
    const card = openModal(`<div class="detail"><div class="cover" style="background-image:url('${esc(item.logo)}')"></div>
      <div><h2>${esc(item.name)}</h2><div class="muted" id="mvMeta">${esc(item.group)}${item.rating ? ' · ★ ' + (+item.rating).toFixed(1) : ''}</div>
      <p id="mvPlot" class="muted">${item.streamId ? 'Ladataan tietoja…' : ''}</p>
      <div class="actions">
        ${resume ? `<button class="btn primary" id="mvResume">▶ Jatka (${dur(prog.pos)})</button><button class="btn" id="mvPlay">Alusta</button>` : '<button class="btn primary" id="mvPlay">▶ Toista</button>'}
        <button class="btn" id="mvFav">${isFav(item.id) ? '★ Suosikki' : '☆ Suosikiksi'}</button>
        <button class="btn ghost" id="mvExt">Ulkoinen soitin</button>
      </div></div></div>`);
    const start = (at) => {
      closeModal();
      player.play(withSource(item), { theater: true, startAt: at });
    };
    card.querySelector('#mvPlay').onclick = () => start(0);
    card.querySelector('#mvResume')?.addEventListener('click', () => start(prog.pos - 5));
    card.querySelector('#mvFav').onclick = async (e) => {
      e.currentTarget.textContent = (await toggleFav(item)) ? '★ Suosikki' : '☆ Suosikiksi';
    };
    card.querySelector('#mvExt').onclick = async () => {
      await api.setPlayHeaders(withSource(item));
      api.openExternal(item.url, item.name).catch((er) => toast(er.message, true));
    };
    if (item.streamId && S.source.type === 'xtream') {
      try {
        const info = await api.movieInfo(S.source.id, item.streamId);
        if (!card.isConnected) return;
        card.querySelector('#mvPlot').textContent = info.plot || '';
        card.querySelector('#mvPlot').classList.remove('muted');
        const meta = [info.year, info.genre, info.duration, info.director && 'Ohj. ' + info.director].filter(Boolean).join(' · ');
        if (meta) card.querySelector('#mvMeta').textContent = meta;
        if (info.cover && !item.logo) card.querySelector('.cover').style.backgroundImage = `url('${info.cover}')`;
      } catch {
        card.querySelector('#mvPlot').textContent = '';
      }
    }
  }

  const seriesCache = new Map();

  async function getSeriesInfo(seriesId) {
    const key = `${S.source.id}:${seriesId}`;
    if (!seriesCache.has(key)) seriesCache.set(key, await api.seriesInfo(S.source.id, seriesId));
    return seriesCache.get(key);
  }

  async function openSeries(item) {
    if (isLocked('series', item.group) && !(await requireUnlock())) return;
    const card = openModal(`<div class="detail"><div class="cover" style="background-image:url('${esc(item.logo)}')"></div>
      <div><h2>${esc(item.name)}</h2><div class="muted" id="seMeta">${esc(item.group)}${item.rating ? ' · ★ ' + (+item.rating).toFixed(1) : ''}</div>
      <p>${esc(item.plot || '')}</p>
      <div class="actions"><button class="btn" id="seFav">${isFav(item.id) ? '★ Suosikki' : '☆ Suosikiksi'}</button></div></div></div>
      <div class="season-tabs" id="seTabs"></div><div id="seEps"><div class="spinner" style="margin:20px auto"></div></div>`);
    card.querySelector('#seFav').onclick = async (e) => {
      e.currentTarget.textContent = (await toggleFav(item)) ? '★ Suosikki' : '☆ Suosikiksi';
    };
    let info;
    try {
      info = await getSeriesInfo(item.seriesId);
    } catch (e) {
      card.querySelector('#seEps').innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    if (!card.isConnected) return;
    const seasons = Object.keys(info.seasons).sort((a, b) => a - b);
    if (info.genre) card.querySelector('#seMeta').textContent = [item.group, info.genre].join(' · ');
    if (!seasons.length) {
      card.querySelector('#seEps').innerHTML = '<p class="muted">Ei jaksoja.</p>';
      return;
    }
    // Pick the season of the last watched episode
    const watched = seasons.flatMap((s) => info.seasons[s]).filter((ep) => S.st.progress[ep.id]).sort((a, b) => S.st.progress[b.id].updated - S.st.progress[a.id].updated)[0];
    let active = watched ? String(watched.season) : seasons[0];
    const drawEps = () => {
      card.querySelector('#seTabs').innerHTML = seasons.map((s) => `<button class="${s === active ? 'active' : ''}" data-s="${s}">Kausi ${s}</button>`).join('');
      card.querySelectorAll('#seTabs button').forEach((b) => (b.onclick = () => ((active = b.dataset.s), drawEps())));
      card.querySelector('#seEps').innerHTML = info.seasons[active]
        .map((ep) => {
          const pr = S.st.progress[ep.id];
          const mark = pr ? (pr.done ? '<span class="watched">✓ Katsottu</span>' : `<span class="muted">${dur(pr.pos)}</span>`) : `<span class="muted">${esc(ep.duration || '')}</span>`;
          return `<div class="ep" data-ep="${esc(ep.id)}"><span class="no">${ep.episode}</span><div style="min-width:0"><div>${esc(ep.name)}</div><div class="epd">${esc(ep.plot)}</div></div>${mark}</div>`;
        })
        .join('');
      card.querySelectorAll('.ep').forEach(
        (el) =>
          (el.onclick = () => {
            const ep = info.seasons[active].find((x) => x.id === el.dataset.ep);
            closeModal();
            playEpisode(item, ep);
          }),
      );
    };
    drawEps();
  }

  function playEpisode(series, ep) {
    const pr = S.st.progress[ep.id];
    const startAt = pr && !pr.done && pr.pos > 30 ? pr.pos - 5 : 0;
    player.play(withSource({ ...ep, seriesName: series.name, seriesLogo: series.logo, group: series.group }), {
      theater: true,
      startAt,
      title: `${series.name} – K${ep.season} J${ep.episode} ${ep.name}`,
    });
  }

  async function playNextEpisode(cur) {
    const ep = cur?.item;
    if (ep?.type !== 'episode') return;
    const info = seriesCache.get(`${S.source.id}:${ep.seriesId}`);
    if (!info) return;
    const all = Object.keys(info.seasons).sort((a, b) => a - b).flatMap((s) => info.seasons[s]);
    const next = all[all.findIndex((e) => e.id === ep.id) + 1];
    if (!next) return toast('Sarjan viimeinen jakso');
    toast(`Seuraava jakso: ${next.name}`);
    const series = S.byId.get(`${S.source.id}:s${ep.seriesId}`) || { name: ep.seriesName, logo: ep.seriesLogo, group: ep.group };
    setTimeout(() => playEpisode(series, next), 1500);
  }

  // ---------------------------------------------------------------------
  // Favorites & continue watching

  async function resolveAndPlay(snap, startAt = 0) {
    if (snap.sourceId && snap.sourceId !== S.source.id) return toast('Kohde kuuluu toiseen soittolistaan', true);
    if (snap.type === 'episode') {
      try {
        const info = await getSeriesInfo(snap.seriesId);
        const ep = Object.values(info.seasons).flat().find((e) => e.id === snap.id);
        if (!ep) throw new Error('Jaksoa ei löytynyt');
        const series = S.byId.get(`${S.source.id}:s${snap.seriesId}`) || { name: snap.seriesName, logo: snap.seriesLogo, group: snap.group };
        return playEpisode(series, ep);
      } catch (e) {
        return toast(e.message, true);
      }
    }
    const item = S.byId.get(snap.id);
    if (!item) return toast('Kohdetta ei enää löydy soittolistasta', true);
    if (item.type === 'live') {
      setSection('live');
      return playLive(item);
    }
    if (item.type === 'series') return openSeries(item);
    if (startAt) return player.play(withSource(item), { theater: true, startAt });
    return openMovie(item);
  }

  function renderFavorites() {
    const favs = Object.values(S.st.favorites).filter((f) => !f.sourceId || f.sourceId === S.source?.id);
    const el = $('#favContent');
    if (!favs.length) {
      el.innerHTML = '<p class="muted">Ei suosikkeja vielä. Lisää kanavia, elokuvia ja sarjoja suosikeiksi ☆-painikkeella.</p>';
      return;
    }
    const sec = (title, list, live) =>
      list.length
        ? `<div class="section-title">${title}</div>` +
          (live
            ? `<div class="card" style="padding:6px">${list.map((f) => `<div class="group-item" data-id="${esc(f.id)}" style="align-items:center;justify-content:flex-start;gap:12px">${logoHtml(f)}<span class="name">${esc(f.name)}</span><span class="spacer"></span><span class="n">${esc(f.group || '')}</span></div>`).join('')}</div>`
            : `<div class="poster-grid" style="padding:0;overflow:visible">${list.map(posterHtml).join('')}</div>`)
        : '';
    el.innerHTML = sec('Kanavat', favs.filter((f) => f.type === 'live'), true) + sec('Elokuvat', favs.filter((f) => f.type === 'movie')) + sec('Sarjat', favs.filter((f) => f.type === 'series'));
    el.onclick = (e) => {
      const t = e.target.closest('[data-id]');
      if (t) resolveAndPlay(S.st.favorites[t.dataset.id]);
    };
  }

  function renderContinue() {
    const el = $('#continueContent');
    const entries = Object.entries(S.st.progress)
      .filter(([, p]) => !p.done && (!p.item.sourceId || p.item.sourceId === S.source?.id))
      .sort((a, b) => b[1].updated - a[1].updated);
    if (!entries.length) {
      el.innerHTML = '<p class="muted">Kesken jääneet elokuvat ja jaksot näkyvät täällä.</p>';
      return;
    }
    el.innerHTML = `<div class="poster-grid" style="padding:0;overflow:visible">${entries
      .map(([id, p]) => {
        const it = p.item;
        const title = it.type === 'episode' ? `${it.seriesName || ''} K${it.season}J${it.episode}` : it.name;
        const logo = it.type === 'episode' ? it.seriesLogo || it.logo : it.logo;
        return `<div class="poster" data-id="${esc(id)}"><div class="img">${esc(title)}${logo ? `<img loading="lazy" src="${esc(logo)}" onerror="this.remove()">` : ''}<div class="bar"><i style="width:${(p.pos / p.dur) * 100}%"></i></div></div><div class="pt">${esc(title)}</div><div class="ps">${dur(p.pos)} / ${dur(p.dur)}</div></div>`;
      })
      .join('')}</div>`;
    el.onclick = (e) => {
      const t = e.target.closest('[data-id]');
      if (!t) return;
      const p = S.st.progress[t.dataset.id];
      resolveAndPlay(p.item, Math.max(0, p.pos - 5));
    };
  }

  // ---------------------------------------------------------------------
  // Settings

  function renderSettings() {
    const el = $('#settingsContent');
    const st = S.st;
    const srcRows = st.sources
      .map(
        (s) => `<div class="source-row"><div class="grow"><b>${esc(s.name)}</b> ${s.id === st.activeSourceId ? '<span class="pill on">Käytössä</span>' : ''}<div class="sub">${s.type === 'xtream' ? `Xtream · ${esc(s.server)} · ${esc(s.username)}` : esc(s.filePath || s.url)}</div></div>
        ${s.id !== st.activeSourceId ? `<button class="btn ghost" data-act="use" data-id="${esc(s.id)}">Käytä</button>` : ''}
        <button class="btn" data-act="refresh" data-id="${esc(s.id)}">Päivitä</button>
        <button class="btn" data-act="edit" data-id="${esc(s.id)}">Muokkaa</button>
        <button class="btn ghost danger" data-act="del" data-id="${esc(s.id)}">Poista</button></div>`,
      )
      .join('');
    const acc = S.lib?.account;
    const accLine = acc ? `<p class="muted">Tili: ${esc(acc.status)}${acc.expires ? ' · voimassa ' + new Date(acc.expires).toLocaleDateString('fi-FI') : ''}${acc.maxConnections ? ` · yhteyksiä ${acc.activeConnections}/${acc.maxConnections}` : ''}</p>` : '';
    const epg = S.epgInfo;
    const epgLine = !S.source ? '' : epg?.loadedAt ? `${epg.programmes.toLocaleString('fi-FI')} ohjelmaa, ${epg.channels} kanavaa · päivitetty ${new Date(epg.loadedAt).toLocaleString('fi-FI')}` : epg ? 'Ei EPG-lähdettä tai ohjelmia ei löytynyt.' : 'Ladataan…';

    const groupChecks = S.lib
      ? [['live', 'Live', S.lib.live], ['movie', 'Elokuvat', S.lib.movies], ['series', 'Sarjat', S.lib.series]]
          .map(([type, label, items]) => {
            const groups = [...new Set(items.map((i) => i.group))];
            if (!groups.length) return '';
            return `<div class="section-title" style="margin-top:12px">${label}</div><div class="checks">${groups
              .map((g) => `<label><input type="checkbox" data-lock="${esc(lockKey(type, g))}" ${st.parental.lockedGroups.includes(lockKey(type, g)) ? 'checked' : ''}>${esc(g)}${st.parental.autoLockAdult && ADULT_RE.test(g) ? ' <span class="pill">auto</span>' : ''}</label>`)
              .join('')}</div>`;
          })
          .join('')
      : '<p class="muted">Lataa soittolista nähdäksesi ryhmät.</p>';

    el.innerHTML = `
      <div class="card"><h3>Soittolistat</h3>${srcRows || '<p class="muted">Ei soittolistoja.</p>'}${accLine}
        <div class="actions" style="margin-top:12px"><button class="btn primary" id="addSrc">+ Lisää soittolista</button></div></div>
      <div class="card"><h3>Ohjelmaopas (EPG)</h3><p class="muted">${epgLine}</p>
        <div class="actions"><button class="btn" id="epgRefresh" ${S.source ? '' : 'disabled'}>Päivitä ohjelmaopas</button></div></div>
      <div class="card"><h3>Soitin</h3>
        <p class="muted">Sisäinen soitin tukee HLS:ää, MPEG-TS:ää ja MP4/WebM:ää. Jos jokin stream ei toistu (esim. AC3-ääni, HEVC tai MKV), voit avata sen ulkoisessa soittimessa, kuten VLC:ssä tai mpv:ssä.</p>
        <div class="form"><label>Ulkoinen soitin<div style="display:flex;gap:8px"><input id="extPath" value="${esc(st.player.externalPath || '')}" readonly style="flex:1" placeholder="Ei asetettu" /><button class="btn" id="extPick">Selaa…</button><button class="btn ghost" id="extClear">Tyhjennä</button></div></label></div></div>
      <div class="card"><h3>Lapsilukko</h3>
        <p class="muted">${st.parental.hasPin ? 'PIN on asetettu. Lukitut ryhmät piilotetaan, kunnes ne avataan sivupalkin lukkopainikkeesta.' : 'PIN-koodia ei ole asetettu — lukitut ryhmät voi avata ilman koodia.'}</p>
        <div class="actions"><button class="btn" id="pinSet">${st.parental.hasPin ? 'Vaihda PIN' : 'Aseta PIN'}</button>${st.parental.hasPin ? '<button class="btn ghost danger" id="pinDel">Poista PIN</button>' : ''}</div>
        <label style="display:flex;gap:8px;align-items:center;margin:8px 0"><input type="checkbox" id="autoAdult" ${st.parental.autoLockAdult ? 'checked' : ''}> Lukitse aikuisviihderyhmät automaattisesti</label>
        <details><summary class="muted" style="cursor:pointer">Valitse lukittavat ryhmät</summary>${groupChecks}
          <div class="actions" style="margin-top:12px"><button class="btn primary" id="saveLocks">Tallenna lukitukset</button></div></details></div>
      <div class="card"><h3>Pikanäppäimet</h3><p class="muted" style="line-height:1.9">
        <b>↑ / ↓</b> vaihda kanavaa · <b>Välilyönti</b> toista/tauko · <b>← / →</b> kelaa 10 s · <b>F</b> koko näyttö · <b>T</b> teatteritila · <b>M</b> mykistä · <b>Esc</b> sulje · <b>Ctrl+F</b> haku</p></div>
      <p class="muted">Kanava ${esc(st.version || '')} — IPTV-soitin. Ei sisällä kanavia tai sisältöä; toista vain lähteitä, joihin sinulla on oikeus.</p>`;

    el.querySelector('#addSrc').onclick = () => editSource();
    el.querySelectorAll('[data-act]').forEach(
      (b) =>
        (b.onclick = async () => {
          const s = st.sources.find((x) => x.id === b.dataset.id);
          if (b.dataset.act === 'edit') return editSource(s);
          if (b.dataset.act === 'use') {
            await api.setActiveSource(s.id);
            S.st.activeSourceId = s.id;
            renderSourceSelect();
            S.st.ui.section = 'live';
            return loadSource(s.id);
          }
          if (b.dataset.act === 'refresh') {
            if (s.id !== st.activeSourceId) {
              await api.setActiveSource(s.id);
              S.st.activeSourceId = s.id;
              renderSourceSelect();
            }
            S.st.ui.section = 'settings';
            return loadSource(s.id, true);
          }
          if (b.dataset.act === 'del') {
            if (!window.confirm(`Poistetaanko "${s.name}"?`)) return;
            await api.removeSource(s.id);
            S.st = await api.getState();
            renderSourceSelect();
            if (S.source?.id === s.id) await loadSource(S.st.activeSourceId);
            setSection('settings');
          }
        }),
    );
    el.querySelector('#epgRefresh').onclick = async (e) => {
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = 'Päivitetään…';
      await loadEpg(true);
      renderSettings();
    };
    el.querySelector('#extPick').onclick = async () => {
      const p = await api.pickExternalPlayer();
      if (!p) return;
      S.st.player = { ...S.st.player, externalPath: p };
      await api.setUser('player', S.st.player);
      renderSettings();
    };
    el.querySelector('#extClear').onclick = async () => {
      S.st.player = { ...S.st.player, externalPath: '' };
      await api.setUser('player', S.st.player);
      renderSettings();
    };
    el.querySelector('#pinSet').onclick = () => changePin();
    el.querySelector('#pinDel')?.addEventListener('click', async () => {
      const pin = await askPin('Poista PIN');
      if (pin == null) return;
      await api.setPin(pin, '');
      S.st = await api.getState();
      renderSettings();
      toast('PIN poistettu');
    });
    const parentalPin = async () => (S.st.parental.hasPin ? askPin('Vahvista PIN') : '');
    el.querySelector('#autoAdult').onchange = async (e) => {
      const want = e.target.checked;
      const pin = await parentalPin();
      if (pin == null) return renderSettings();
      await api.setParental(pin, { autoLockAdult: want });
      S.st = await api.getState();
      rerenderAll();
    };
    el.querySelector('#saveLocks')?.addEventListener('click', async () => {
      const locked = $$('[data-lock]', el).filter((c) => c.checked).map((c) => c.dataset.lock);
      const pin = await parentalPin();
      if (pin == null) return;
      try {
        await api.setParental(pin, { lockedGroups: locked });
        S.st = await api.getState();
        toast('Lukitukset tallennettu');
        rerenderAll();
      } catch (e) {
        toast(e.message, true);
      }
    });
  }

  function changePin() {
    const has = S.st.parental.hasPin;
    const card = openModal(`<h2>${has ? 'Vaihda PIN' : 'Aseta PIN'}</h2><div class="form">
      ${has ? '<label>Nykyinen PIN<input type="password" inputmode="numeric" id="pOld" maxlength="8"></label>' : ''}
      <label>Uusi PIN (4–8 numeroa)<input type="password" inputmode="numeric" id="pNew" maxlength="8"></label>
      <label>Toista uusi PIN<input type="password" inputmode="numeric" id="pNew2" maxlength="8"></label>
      <div class="error" id="pErr"></div>
      <div class="actions"><button class="btn primary" id="pSave">Tallenna</button><button class="btn ghost" data-close>Peruuta</button></div></div>`, { small: true });
    card.querySelector('#pSave').onclick = async () => {
      const n = card.querySelector('#pNew').value;
      if (n !== card.querySelector('#pNew2').value) return (card.querySelector('#pErr').textContent = 'PIN-koodit eivät täsmää');
      try {
        await api.setPin(card.querySelector('#pOld')?.value || '', n);
        S.st = await api.getState();
        S.unlocked = false;
        updateLockButton();
        closeModal();
        toast('PIN tallennettu');
        renderSettings();
      } catch (e) {
        card.querySelector('#pErr').textContent = e.message;
      }
    };
  }

  // ---------------------------------------------------------------------
  // Keyboard

  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName) && document.activeElement.type !== 'range';
    if (e.key === 'Escape') {
      if (!$('#modal').classList.contains('hidden')) return closeModal();
      if (typing) return document.activeElement.blur();
      if (document.fullscreenElement) return document.exitFullscreen();
      if (player.isTheater) return player.exit();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      const id = { live: '#liveSearch', movies: '#movieSearch', series: '#seriesSearch' }[S.section];
      if (id) $(id).focus();
      return;
    }
    if (typing || !$('#modal').classList.contains('hidden')) return;
    const active = Boolean(player.current);
    switch (e.key) {
      case ' ':
      case 'k':
        if (active) {
          e.preventDefault();
          player.togglePlay();
          player.poke();
        }
        break;
      case 'f':
        if (active) player.toggleFullscreen();
        break;
      case 't':
        if (active) player.setTheater(!player.isTheater);
        break;
      case 'm':
        if (active) player.video.muted = !player.video.muted;
        break;
      case 'ArrowUp':
      case 'ArrowDown':
      case 'PageUp':
      case 'PageDown':
        if (S.section === 'live' || (player.current?.live && player.isTheater)) {
          e.preventDefault();
          zap(e.key === 'ArrowUp' || e.key === 'PageUp' ? -1 : 1);
        }
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        if (active && !player.current.live) {
          e.preventDefault();
          player.seekBy(e.key === 'ArrowLeft' ? -10 : 10);
        }
        break;
    }
  });

  // Refresh "now playing" lines every minute
  setInterval(() => {
    if (S.section === 'live') {
      liveList.refresh();
      const ch = S.byId.get(S.live.playing);
      if (ch) renderLiveInfo(ch);
    }
  }, 60000);

  // ---------------------------------------------------------------------
  // Boot

  (async () => {
    S.st = await api.getState();
    renderSourceSelect();
    updateLockButton();
    if (!S.st.sources.length) {
      setSection('live');
      return showEmpty();
    }
    await loadSource(S.st.activeSourceId || S.st.sources[0].id);
  })().catch((e) => showEmpty(`<div><h2>Virhe</h2><p class="error">${esc(e.message)}</p></div>`));
})();
