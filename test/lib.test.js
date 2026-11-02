'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { parseM3U } = require('../src/lib/m3u');
const { parseXmltvBuffer, parseXmltvStream, parseXmltvTime, buildEpgIndex } = require('../src/lib/xmltv');
const { XtreamClient } = require('../src/lib/xtream');
const { Library } = require('../src/lib/library');
const { FileCache, JsonStore } = require('../src/lib/store');
const { redact } = require('../src/lib/net');

const M3U = `﻿#EXTM3U url-tvg="http://epg.example/guide.xml.gz"
#EXTINF:-1 tvg-id="yle1.fi" tvg-name="Yle TV1" tvg-logo="http://l/y1.png" group-title="Suomi, HD",Yle TV1 HD
http://srv/live/1.m3u8
#EXTINF:-1 tvg-id="" group-title="Elokuvat",Jokin elokuva (2020)
http://srv/movie/u/p/55.mkv
#EXTINF:-1,Ilman ryhmää
#EXTGRP:Uutiset
#EXTVLCOPT:http-user-agent=MyUA/1.0
http://srv/live/2.ts
#EXTINF:-1 tvg-id="mtv3.fi" group-title='Suomi',MTV3
http://srv/live/3.ts|User-Agent=Kodi&Referer=http%3A%2F%2Fref
`;

test('M3U: attributes, groups, options, movie detection', () => {
  const r = parseM3U(M3U, { sourceId: 's1' });
  assert.deepStrictEqual(r.epgUrls, ['http://epg.example/guide.xml.gz']);
  assert.strictEqual(r.live.length, 3);
  assert.strictEqual(r.movies.length, 1);
  const [yle, uut, mtv] = r.live;
  assert.strictEqual(yle.name, 'Yle TV1 HD');
  assert.strictEqual(yle.group, 'Suomi, HD'); // comma inside quotes
  assert.strictEqual(yle.epgId, 'yle1.fi');
  assert.strictEqual(yle.logo, 'http://l/y1.png');
  assert.strictEqual(uut.group, 'Uutiset');
  assert.strictEqual(uut.userAgent, 'MyUA/1.0');
  assert.strictEqual(mtv.group, 'Suomi');
  assert.strictEqual(mtv.url, 'http://srv/live/3.ts');
  assert.strictEqual(mtv.userAgent, 'Kodi');
  assert.strictEqual(mtv.referer, 'http://ref');
  assert.strictEqual(r.movies[0].name, 'Jokin elokuva (2020)');
});

function makeXmltv(now) {
  const fmt = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`;
  };
  const progs = [];
  for (let i = -30; i < 200; i++) {
    const s = now + i * 3600e3;
    progs.push(`<programme start="${fmt(s)}" stop="${fmt(s + 3600e3)}" channel="yle1.fi"><title lang="fi">Ohjelma ${i} &amp; muuta</title><desc><![CDATA[Kuvaus <b>${i}</b>]]></desc></programme>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<tv generator-info-name="t">
  <channel id="yle1.fi"><display-name>Yle TV1</display-name><icon src="http://i/y1.png"/></channel>
  <channel id="mtv3.fi"><display-name lang="fi">MTV3 HD</display-name></channel>
  ${progs.join('\n  ')}
  <programme start="${fmt(now)}" stop="${fmt(now + 1800e3)}" channel="mtv3.fi"><title>Uutiset</title></programme>
</tv>`;
}

test('XMLTV: time parsing with offsets', () => {
  assert.strictEqual(parseXmltvTime('20261102101500 +0200'), Date.UTC(2026, 10, 2, 8, 15, 0));
  assert.strictEqual(parseXmltvTime('20261102101500 -0130'), Date.UTC(2026, 10, 2, 11, 45, 0));
  assert.strictEqual(parseXmltvTime('20261102101500'), Date.UTC(2026, 10, 2, 10, 15, 0));
});

test('XMLTV: buffer + gzip, window filtering, entities, name matching', () => {
  const now = Math.floor(Date.now() / 3600e3) * 3600e3;
  const xml = makeXmltv(now);
  for (const buf of [Buffer.from(xml), zlib.gzipSync(xml)]) {
    const epg = parseXmltvBuffer(buf, { from: now - 12 * 3600e3, to: now + 72 * 3600e3 });
    const list = epg.programmes['yle1.fi'];
    assert.ok(list.length >= 84 && list.length <= 86, `window count ${list.length}`);
    const cur = list.find((p) => p.start <= now && p.stop > now);
    assert.strictEqual(cur.title, 'Ohjelma 0 & muuta');
    assert.strictEqual(cur.desc, 'Kuvaus <b>0</b>');
    const resolve = buildEpgIndex(epg);
    assert.strictEqual(resolve('', 'FI: MTV3'), 'mtv3.fi');
    assert.strictEqual(resolve('YLE1.FI', 'x'), 'yle1.fi');
    assert.strictEqual(resolve('', 'Tuntematon'), null);
  }
});

test('XMLTV: streaming parser across tiny chunks', async () => {
  const now = Math.floor(Date.now() / 3600e3) * 3600e3;
  const gz = zlib.gzipSync(makeXmltv(now));
  let i = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (i >= gz.length) return ctrl.close();
      ctrl.enqueue(new Uint8Array(gz.subarray(i, i + 97)));
      i += 97;
    },
  });
  const epg = await parseXmltvStream(stream);
  assert.ok(epg.programmes['yle1.fi'].length > 80);
  assert.strictEqual(epg.programmes['mtv3.fi'][0].title, 'Uutiset');
});

function mockXtreamServer() {
  const now = Math.floor(Date.now() / 3600e3) * 3600e3;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (o) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(o));
    };
    if (u.pathname === '/xmltv.php') return res.end(makeXmltv(now));
    if (u.pathname !== '/player_api.php') return res.writeHead(404).end();
    if (u.searchParams.get('password') !== 'p@ss') return send({ user_info: { auth: 0 } });
    switch (u.searchParams.get('action')) {
      case null:
        return send({ user_info: { auth: 1, status: 'Active', exp_date: '1893456000', max_connections: '2', active_cons: '0', allowed_output_formats: ['m3u8', 'ts'] } });
      case 'get_live_categories':
        return send([{ category_id: '1', category_name: 'Suomi' }]);
      case 'get_live_streams':
        return send([{ num: 1, name: 'Yle TV1', stream_id: 101, stream_icon: 'i', epg_channel_id: 'yle1.fi', category_id: '1', tv_archive: 1, tv_archive_duration: 7 }]);
      case 'get_vod_categories':
        return send([{ category_id: '9', category_name: 'Toiminta' }]);
      case 'get_vod_streams':
        return send([{ name: 'Elokuva', stream_id: 5, container_extension: 'mkv', category_id: '9', rating: '7.1' }]);
      case 'get_series_categories':
        return send([]);
      case 'get_series':
        return send([{ name: 'Sarja', series_id: 77, cover: 'c', category_id: '3' }]);
      case 'get_series_info':
        return send({ info: { plot: 'Juoni' }, episodes: { 1: [{ id: '900', episode_num: 1, title: 'Pilotti', container_extension: 'mp4', info: { plot: 'x' } }] } });
      default:
        return send([]);
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

test('Xtream: login, catalog, series, EPG via Library', async () => {
  const server = await mockXtreamServer();
  const base = `127.0.0.1:${server.address().port}`;
  try {
    const bad = new XtreamClient({ server: base, username: 'u', password: 'wrong' });
    await assert.rejects(bad.login(), /Väärä/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanava-'));
    const lib = new Library({ cache: new FileCache(dir), getSecret: (s) => s.password, log: () => {} });
    const source = { id: 'x1', name: 'Testi', type: 'xtream', server: `http://${base}/`, username: 'u', password: 'p@ss' };
    const data = await lib.load(source);
    assert.strictEqual(data.account.status, 'Active');
    assert.strictEqual(data.live[0].url, `http://${base}/live/u/p%40ss/101.m3u8`);
    assert.strictEqual(data.live[0].group, 'Suomi');
    assert.strictEqual(data.movies[0].url, `http://${base}/movie/u/p%40ss/5.mkv`);
    assert.strictEqual(data.movies[0].group, 'Toiminta');
    assert.strictEqual(data.series[0].group, 'Muut');

    const si = await lib.seriesInfo(source, 77);
    assert.strictEqual(si.seasons[1][0].url, `http://${base}/series/u/p%40ss/900.mp4`);

    const sum = await lib.loadEpg(source);
    assert.ok(sum.programmes > 80);
    const now = Date.now();
    const epg = lib.epgFor('x1', data.live, now - 3600e3, now + 3 * 3600e3);
    assert.ok(epg[data.live[0].id].length >= 3);

    // Cached reload without the server
    const lib2 = new Library({ cache: new FileCache(dir), getSecret: () => '', log: () => {} });
    const again = await lib2.load(source);
    assert.strictEqual(again.live.length, 1);

    assert.match(lib.catchupUrl(source, data.live[0], Date.UTC(2026, 0, 1, 10), Date.UTC(2026, 0, 1, 11)), /\/timeshift\/u\/p%40ss\/60\/2026-01-01:\d\d-00\/101\.ts$/);
  } finally {
    server.close();
  }
});

test('redact hides credentials', () => {
  assert.strictEqual(redact('http://h/player_api.php?username=a&password=b'), 'http://h/player_api.php?username=***&password=***');
  assert.strictEqual(redact('http://h/live/user/pw/1.ts'), 'http://h/live/***/***/1.ts');
});

test('JsonStore persists and merges defaults', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kanava-')), 's.json');
  const s = new JsonStore(file);
  s.set('favorites', { a: 1 });
  s.saveNow();
  const s2 = new JsonStore(file);
  assert.deepStrictEqual(s2.get('favorites'), { a: 1 });
  assert.strictEqual(s2.get('parental').autoLockAdult, true);
});
