'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  sources: [],
  activeSourceId: null,
  favorites: {},
  progress: {},
  recent: [],
  parental: { pinHash: '', lockedGroups: [], autoLockAdult: true },
  player: { externalPath: '', bufferSeconds: 30 },
  ui: { section: 'live', group: null },
};

class JsonStore {
  constructor(file) {
    this.file = file;
    this.data = structuredClone(DEFAULTS);
    this._timer = null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.data = deepMerge(structuredClone(DEFAULTS), raw);
    } catch {
      /* first run */
    }
  }

  get(key) {
    return key ? this.data[key] : this.data;
  }

  set(key, value) {
    this.data[key] = value;
    this.saveSoon();
  }

  saveSoon() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.saveNow(), 400);
  }

  saveNow() {
    clearTimeout(this._timer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      base[k] = deepMerge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

// Small JSON cache for downloaded playlists / EPG.
class FileCache {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }
  _p(key) {
    return path.join(this.dir, key.replace(/[^\w.-]/g, '_') + '.json');
  }
  read(key) {
    try {
      return JSON.parse(fs.readFileSync(this._p(key), 'utf8'));
    } catch {
      return null;
    }
  }
  write(key, value) {
    const p = this._p(key);
    fs.writeFileSync(p + '.tmp', JSON.stringify(value));
    fs.renameSync(p + '.tmp', p);
  }
  remove(prefix) {
    for (const f of fs.readdirSync(this.dir)) if (f.startsWith(prefix.replace(/[^\w.-]/g, '_'))) fs.rmSync(path.join(this.dir, f), { force: true });
  }
}

module.exports = { JsonStore, FileCache, DEFAULTS };
