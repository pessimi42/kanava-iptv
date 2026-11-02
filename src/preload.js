'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

contextBridge.exposeInMainWorld('kanava', {
  getState: () => call('state:get'),
  saveSource: (src) => call('sources:save', src),
  removeSource: (id) => call('sources:remove', id),
  setActiveSource: (id) => call('sources:setActive', id),
  pickPlaylistFile: () => call('sources:pickFile'),
  loadLibrary: (id, force) => call('library:load', id, force),
  loadEpg: (id, force) => call('epg:load', id, force),
  epgFor: (id, channels, from, to) => call('epg:for', id, channels, from, to),
  seriesInfo: (id, seriesId) => call('series:info', id, seriesId),
  movieInfo: (id, streamId) => call('movie:info', id, streamId),
  catchupUrl: (id, item, start, stop) => call('catchup:url', id, item, start, stop),
  setPlayHeaders: (item) => call('player:headers', item),
  openExternal: (url, title) => call('player:external', url, title),
  pickExternalPlayer: () => call('player:pickExternal'),
  setUser: (key, value) => call('user:set', key, value),
  checkPin: (pin) => call('pin:check', pin),
  setPin: (oldPin, newPin) => call('pin:set', oldPin, newPin),
  setParental: (pin, patch) => call('parental:set', pin, patch),
  toggleFullscreen: (on) => call('win:fullscreen', on),
  platform: process.platform,
});
