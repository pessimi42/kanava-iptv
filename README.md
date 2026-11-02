# Kanava

IPTV-soitin työpöydälle (Windows, macOS, Linux), tehty Electronilla. Kanava on pelkkä soitin: se ei sisällä kanavia tai sisältöä, vaan toistaa soittolistoja, jotka lisäät itse.

## Ominaisuudet

- **Lähteet:** M3U/M3U8-osoite, M3U-tiedosto ja Xtream Codes -tunnukset (useita lähteitä, vaihto sivupalkista)
- **Live-TV:** ryhmät, haku, virtuaalilista (toimii kymmenillä tuhansilla kanavilla), nyt/seuraavaksi-tiedot edistymispalkkeineen, kanavan vaihto nuolinäppäimillä
- **Ohjelmaopas:** XMLTV-EPG (myös .gz), ruudukkonäkymä, "nyt"-viiva, ohjelmatiedot
- **Catch-up:** Xtreamin timeshift sekä M3U:n `catchup="append"` ja `flussonic`
- **Elokuvat ja sarjat:** Xtream VOD -kirjasto, kategoriat, haku, lajittelu, tiedot, kaudet ja jaksot, automaattinen seuraava jakso
- **Jatka katselua** ja **suosikit** (kanavat, elokuvat, sarjat)
- **Lapsilukko:** PIN, lukittavat ryhmät, aikuisviihderyhmien automaattinen lukitus
- **Soitin:** HLS (hls.js), MPEG-TS (mpegts.js), MP4/WebM natiivisti; teatteritila, koko näyttö, ääniraidat; varasoittimena VLC tai mpv
- Xtream-salasanat salataan käyttöjärjestelmän avainnipulla (Electron `safeStorage`), eikä stream-osoitteita (joissa tunnukset ovat) tallenneta suosikkeihin tai historiaan

## Käyttö

Vaatii Node.js 20+.

```bash
npm install
npm start          # käynnistä kehitystilassa
npm test           # parserien ja Xtream-asiakkaan testit
npm run dist:win   # Windows-asennusohjelma (NSIS + portable) → dist/
npm run dist:mac   # macOS .dmg (rakennettava Macilla)
npm run dist:linux # AppImage + .deb
```

## Pikanäppäimet

| Näppäin | Toiminto |
|---|---|
| ↑ / ↓, PgUp / PgDn | Edellinen / seuraava kanava |
| Välilyönti / K | Toista / tauko |
| ← / → | Kelaa 10 s (VOD) |
| F | Koko näyttö |
| T | Teatteritila |
| M | Mykistä |
| Esc | Sulje / poistu |
| Ctrl+F | Haku |

## Rakenne

```
src/
  main.js          Electron-pääprosessi: IPC, CORS- ja User-Agent-käsittely, ulkoinen soitin
  preload.js       Turvallinen silta renderöijään (contextIsolation + sandbox)
  lib/
    m3u.js         M3U-parseri (EXTINF-attribuutit, EXTGRP, EXTVLCOPT, Kodi-tyyliset |otsakkeet)
    xtream.js      Xtream Codes player_api -asiakas
    xmltv.js       Riippuvuudeton suoratoistava XMLTV-parseri (gzip-tuki) ja kanavien yhdistely
    library.js     Lähteiden lataus, välimuisti ja EPG-haut
    store.js       Asetukset ja välimuisti JSON-tiedostoina (userData-kansiossa)
    net.js         HTTP-apurit, tunnusten piilotus virheilmoituksista
  renderer/        Käyttöliittymä (index.html, styles.css, app.js, player.js, vlist.js, util.js)
test/lib.test.js   Testit (sis. mock-Xtream-palvelin)
```

## Rajoitukset

Sisäinen soitin käyttää Chromiumin mediapinoa, joten AC3/E-AC3-ääni, HEVC ja osa MKV-tiedostoista eivät välttämättä toistu. Aseta tällöin VLC tai mpv ulkoiseksi soittimeksi (Asetukset → Soitin) ja käytä ⇱-painiketta.

## Huomio

Toista vain lähteitä, joihin sinulla on oikeus. Monet halpoja "kaikki kanavat" -tilauksia myyvät IPTV-palvelut ovat laittomia.
