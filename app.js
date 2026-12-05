'use strict';
/*
 * Spotify → Navidrome playlist import. Runs entirely in the browser:
 *  - Spotify Web API via Authorization Code + PKCE (no client secret needed)
 *  - Navidrome via the Subsonic API (token auth: md5(password + salt))
 */

const $ = (s) => document.querySelector(s);
const MATCH_OK = 80;      // score >= this: matched, included by default
const MATCH_MAYBE = 55;   // score >= this: uncertain, shown but not included by default
const CONCURRENCY = 4;
const CLIENT_NAME = 'spotify-to-navidrome';

let rows = [];            // [{ sp: spotifyTrack, candidates: [{song, score}], selected: idx|-1, include: bool }]
let playlistMeta = null;

// ---------------------------------------------------------------- helpers

function alertMsg(msg, type = 'danger') {
  const div = document.createElement('div');
  div.className = `alert alert-${type} alert-dismissible`;
  div.textContent = msg;
  const btn = document.createElement('button');
  btn.className = 'btn-close';
  btn.onclick = () => div.remove();
  div.append(btn);
  $('#alerts').append(div);
}

function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children.filter((c) => c != null));
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomString(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

function base64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Compact MD5 (needed for Subsonic token auth; WebCrypto has no MD5).
function md5(str) {
  const bytes = new TextEncoder().encode(str);
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32);
  const len = bytes.length;
  const nBlocks = ((len + 8) >> 6) + 1;
  const w = new Uint32Array(nBlocks * 16);
  for (let i = 0; i < len; i++) w[i >> 2] |= bytes[i] << ((i % 4) * 8);
  w[len >> 2] |= 0x80 << ((len % 4) * 8);
  w[nBlocks * 16 - 2] = (len * 8) >>> 0;
  w[nBlocks * 16 - 1] = Math.floor(len / 0x20000000);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let blk = 0; blk < nBlocks; blk++) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + w[blk * 16 + g]) >>> 0;
      const s = S[(i >> 4) * 4 + (i % 4)];
      A = D; D = C; C = B;
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((x) => [0, 8, 16, 24].map((sh) => ((x >>> sh) & 255).toString(16).padStart(2, '0')).join(''))
    .join('');
}

// ---------------------------------------------------------------- settings

const LS = {
  get: (k) => { try { return JSON.parse(localStorage.getItem('s2n.' + k)); } catch { return null; } },
  set: (k, v) => localStorage.setItem('s2n.' + k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem('s2n.' + k),
};

const redirectUri = () => location.origin + location.pathname;

function loadSettings() {
  $('#redirectUri').value = redirectUri();
  $('#clientId').value = LS.get('clientId') || '';
  const nd = LS.get('nd');
  if (nd) {
    $('#ndUrl').value = nd.url || '';
    $('#ndUser').value = nd.user || '';
    if (nd.token) { $('#ndPass').placeholder = '(saved)'; $('#remember').checked = true; }
  }
  $('#playlistInput').value = sessionStorage.getItem('s2n.playlist') || '';
}

function saveSettings() {
  LS.set('clientId', $('#clientId').value.trim());
  const prev = LS.get('nd') || {};
  const nd = { url: $('#ndUrl').value.trim(), user: $('#ndUser').value.trim() };
  if ($('#remember').checked) {
    const auth = ndAuth(false);
    if (auth) { nd.token = auth.t; nd.salt = auth.s; } else if (prev.token && prev.user === nd.user) { nd.token = prev.token; nd.salt = prev.salt; }
  }
  LS.set('nd', nd);
}

// ---------------------------------------------------------------- Spotify

async function spotifyLogin() {
  const clientId = $('#clientId').value.trim();
  if (!clientId) return alertMsg('Enter your Spotify Client ID first.');
  saveSettings();
  sessionStorage.setItem('s2n.playlist', $('#playlistInput').value.trim());
  const verifier = randomString(64);
  const state = randomString(16);
  sessionStorage.setItem('s2n.verifier', verifier);
  sessionStorage.setItem('s2n.state', state);
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: 'playlist-read-private playlist-read-collaborative',
    state,
  });
}

async function tokenRequest(params) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: LS.get('clientId'), ...params }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Spotify token error: ${j.error_description || j.error || res.status}`);
  const prev = LS.get('spToken') || {};
  const tok = {
    access_token: j.access_token,
    refresh_token: j.refresh_token || prev.refresh_token,
    expires_at: Date.now() + (j.expires_in - 60) * 1000,
  };
  LS.set('spToken', tok);
  return tok;
}

async function handleSpotifyCallback() {
  const p = new URLSearchParams(location.search);
  if (!p.has('code') && !p.has('error')) return;
  history.replaceState(null, '', redirectUri());
  if (p.get('error')) return alertMsg('Spotify login failed: ' + p.get('error'));
  if (p.get('state') !== sessionStorage.getItem('s2n.state')) return alertMsg('Spotify login failed: state mismatch.');
  await tokenRequest({
    grant_type: 'authorization_code',
    code: p.get('code'),
    redirect_uri: redirectUri(),
    code_verifier: sessionStorage.getItem('s2n.verifier'),
  });
  sessionStorage.removeItem('s2n.verifier');
  sessionStorage.removeItem('s2n.state');
}

async function spotifyAccessToken() {
  let tok = LS.get('spToken');
  if (!tok) throw new Error('Not connected to Spotify.');
  if (Date.now() > tok.expires_at) {
    if (!tok.refresh_token) throw new Error('Spotify session expired, please reconnect.');
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh_token });
  }
  return tok.access_token;
}

async function spotifyGet(url) {
  if (!url.startsWith('http')) url = 'https://api.spotify.com/v1' + url;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + await spotifyAccessToken() } });
    if (res.status === 429) { await sleep((+res.headers.get('Retry-After') || 2) * 1000); continue; }
    if (res.status === 401) { LS.del('spToken'); updateSpotifyStatus(); throw new Error('Spotify session invalid, please reconnect.'); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Spotify API ${res.status}: ${j.error?.message || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return j;
  }
  throw new Error('Spotify rate limit, try again later.');
}

function parsePlaylistId(input) {
  const m = input.match(/playlist[/:]([A-Za-z0-9]{22})/) || input.match(/^([A-Za-z0-9]{22})$/);
  return m ? m[1] : null;
}

async function fetchPlaylist(id) {
  const meta = await spotifyGet(`/playlists/${id}?fields=name,owner(display_name),external_urls`);
  // Newer API uses /items with an `item` field; older one /tracks with `track`. Support both.
  let page;
  try {
    page = await spotifyGet(`/playlists/${id}/items?limit=50&additional_types=track`);
  } catch (e) {
    if (e.status !== 404) throw e;
    page = await spotifyGet(`/playlists/${id}/tracks?limit=50&additional_types=track`);
  }
  const tracks = [];
  for (;;) {
    for (const it of page.items) {
      const t = it.item ?? it.track;
      if (!t || (t.type && t.type !== 'track')) continue;
      tracks.push({
        title: t.name,
        artists: (t.artists || []).map((a) => a.name).filter(Boolean),
        album: t.album?.name || '',
        durationMs: t.duration_ms || 0,
        isrc: t.external_ids?.isrc || '',
        url: t.external_urls?.spotify || '',
      });
    }
    if (!page.next) break;
    page = await spotifyGet(page.next);
  }
  return { name: meta.name, owner: meta.owner?.display_name, url: meta.external_urls?.spotify, tracks };
}

function updateSpotifyStatus() {
  const ok = !!LS.get('spToken');
  $('#spotifyStatus').textContent = ok ? 'connected' : 'not connected';
  $('#spotifyStatus').className = 'ms-2 small-muted ' + (ok ? 'text-success' : '');
  $('#spotifyLogout').classList.toggle('d-none', !ok);
  $('#spotifyLogin').textContent = ok ? 'Reconnect' : 'Connect Spotify';
}

// ---------------------------------------------------------------- Subsonic

function ndAuth(allowSaved = true) {
  const user = $('#ndUser').value.trim();
  const pass = $('#ndPass').value;
  if (pass) {
    const salt = randomString(12);
    return { u: user, t: md5(pass + salt), s: salt };
  }
  const saved = LS.get('nd');
  if (allowSaved && saved?.token && saved.user === user) return { u: user, t: saved.token, s: saved.salt };
  return null;
}

async function nd(method, params = {}, post = false) {
  const base = $('#ndUrl').value.trim().replace(/\/+$/, '');
  if (!base) throw new Error('Enter your Navidrome URL.');
  const auth = ndAuth();
  if (!auth) throw new Error('Enter your Navidrome password.');
  const qs = new URLSearchParams({ ...auth, v: '1.16.1', c: CLIENT_NAME, f: 'json' });
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach((x) => qs.append(k, x)); else if (v != null) qs.append(k, v);
  }
  const url = `${base}/rest/${method}`;
  let res;
  try {
    // POST keeps long song lists out of the URL; form bodies avoid a CORS preflight.
    res = post ? await fetch(url, { method: 'POST', body: qs }) : await fetch(`${url}?${qs}`);
  } catch (e) {
    throw new Error(`Cannot reach ${base} (${e.message}). Check the URL, CORS, and http/https mixed content.`);
  }
  const j = await res.json().catch(() => null);
  const r = j?.['subsonic-response'];
  if (!r) throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
  if (r.status !== 'ok') throw new Error(`Subsonic error: ${r.error?.message || 'unknown'}`);
  return r;
}

// ---------------------------------------------------------------- matching

function norm(s) {
  return (s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Strip "(feat. X)", " - Remastered 2011", "[Deluxe Edition]" etc.
const NOISE = 'feat|ft|featuring|with|remaster|remastered|version|edit|mono|stereo|bonus|deluxe|explicit|clean|live|single|anniversary|edition|expanded|demo|acoustic|radio';
function cleanTitle(s) {
  return (s || '')
    .replace(new RegExp(`\\s*[(\\[][^)\\]]*\\b(${NOISE})\\b[^)\\]]*[)\\]]`, 'gi'), '')
    .replace(new RegExp(`\\s+-\\s+.*\\b(${NOISE}|mix)\\b.*$`, 'i'), '')
    .replace(/\s+(feat|ft)\.?\s.*$/i, '')
    .trim();
}

function tokens(s) { return new Set(norm(s).split(' ').filter(Boolean)); }

function dice(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return (2 * inter) / (A.size + B.size);
}

function titleScore(sp, cand) {
  if (norm(sp) === norm(cand)) return 1;
  const a = norm(cleanTitle(sp)), b = norm(cleanTitle(cand));
  if (a && a === b) return 0.92;
  if (a && b && (a.startsWith(b) || b.startsWith(a))) return 0.75;
  return dice(cleanTitle(sp), cleanTitle(cand)) * 0.8;
}

function artistScore(spArtists, song) {
  const candNames = [
    ...(song.artists || []).map((a) => a.name),
    song.artist, song.displayArtist, song.albumArtist,
  ].filter(Boolean);
  const candJoined = norm(candNames.join(' '));
  for (const a of spArtists) {
    const n = norm(a);
    if (!n) continue;
    if (candNames.some((c) => norm(c) === n)) return 1;
    if (` ${candJoined} `.includes(` ${n} `)) return 0.95;
  }
  return dice(spArtists.join(' '), candNames.join(' '));
}

function durationScore(ms, sec) {
  if (!ms || !sec) return 0.5;
  const d = Math.abs(ms / 1000 - sec);
  if (d <= 3) return 1;
  if (d <= 10) return 0.7;
  if (d <= 30) return 0.3;
  return 0;
}

function scoreSong(sp, song) {
  const isrcs = [].concat(song.isrc || []);
  if (sp.isrc && isrcs.some((i) => i.toUpperCase() === sp.isrc.toUpperCase())) return 100;
  const t = titleScore(sp.title, song.title);
  const a = artistScore(sp.artists, song);
  if (t < 0.5 || a < 0.4) return Math.round(Math.min(t, a) * 50);
  const d = durationScore(sp.durationMs, song.duration);
  const album = norm(cleanTitle(sp.album)) === norm(cleanTitle(song.album)) ? 5 : 0;
  return Math.min(99, Math.round(t * 50 + a * 35 + d * 10 + album));
}

function searchQuery(s) {
  // Navidrome matches on word prefixes; punctuation only hurts.
  return (s || '').replace(/[^\p{L}\p{N}'’]+/gu, ' ').trim();
}

async function matchTrack(sp) {
  const title = cleanTitle(sp.title) || sp.title;
  const queries = [
    `${title} ${sp.artists[0] || ''}`,
    title,
  ].map(searchQuery).filter((q, i, arr) => q && arr.indexOf(q) === i);

  const seen = new Map();
  for (const q of queries) {
    const r = await nd('search3', { query: q, songCount: 30, artistCount: 0, albumCount: 0 });
    for (const song of r.searchResult3?.song || []) {
      if (!seen.has(song.id)) seen.set(song.id, { song, score: scoreSong(sp, song) });
    }
    if ([...seen.values()].some((c) => c.score >= MATCH_OK)) break;
  }
  return [...seen.values()]
    .filter((c) => c.score >= 30)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
}

async function runPool(items, worker, onProgress) {
  let next = 0, done = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
      onProgress(++done, items.length);
    }
  });
  await Promise.all(runners);
}

// ---------------------------------------------------------------- UI

function setProgress(done, total) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  $('#progressWrap').classList.remove('d-none');
  $('#progressBar').style.width = pct + '%';
  $('#progressBar').textContent = `${done} / ${total}`;
}

function rowStatus(r) {
  const c = r.candidates[r.selected];
  if (!c) return 'missing';
  return c.score >= MATCH_OK ? 'matched' : 'uncertain';
}

function songLabel(c) {
  const s = c.song;
  const dur = s.duration ? ` [${Math.floor(s.duration / 60)}:${String(s.duration % 60).padStart(2, '0')}]` : '';
  return `${s.artist || '?'} – ${s.title} (${s.album || '?'})${dur}`;
}

function renderTable() {
  const tbody = $('#results tbody');
  tbody.replaceChildren();
  const filter = $('#filters .active').dataset.filter;
  rows.forEach((r, i) => {
    const status = rowStatus(r);
    if (filter !== 'all' && filter !== status) return;
    const sp = r.sp;

    const select = el('select', { className: 'form-select form-select-sm' },
      el('option', { value: '-1', textContent: '— no match —' }),
      ...r.candidates.map((c, ci) => el('option', { value: String(ci), textContent: `${c.score} · ${songLabel(c)}` })));
    select.value = String(r.selected);
    select.onchange = () => {
      r.selected = +select.value;
      r.include = r.selected >= 0;
      refresh();
    };

    const cb = el('input', { type: 'checkbox', className: 'form-check-input', checked: r.include, disabled: r.selected < 0 });
    cb.onchange = () => { r.include = cb.checked; refresh(); };

    const score = r.candidates[r.selected]?.score;
    const badgeCls = { matched: 'success', uncertain: 'warning', missing: 'danger' }[status];
    const spDur = sp.durationMs ? ` [${Math.floor(sp.durationMs / 60000)}:${String(Math.round(sp.durationMs / 1000) % 60).padStart(2, '0')}]` : '';

    tbody.append(el('tr', { className: status === 'missing' ? 'table-danger' : status === 'uncertain' ? 'table-warning' : '' },
      el('td', { textContent: i + 1 }),
      el('td', {},
        el('div', { textContent: sp.title }),
        el('div', { className: 'small-muted', textContent: `${sp.artists.join(', ')} · ${sp.album}${spDur}` })),
      el('td', {}, r.candidates.length ? select : el('span', { className: 'small-muted', textContent: 'nothing found' })),
      el('td', {}, el('span', { className: `badge text-bg-${badgeCls}`, textContent: score ?? '—' })),
      el('td', {}, cb)));
  });
}

function missingRows() { return rows.filter((r) => !r.include); }

function renderMissing() {
  const missing = missingRows();
  $('#missingCount').textContent = missing.length;
  let text;
  if ($('#viewAlbums').checked) {
    const albums = new Map();
    for (const { sp } of missing) {
      const key = `${sp.artists[0] || '?'} – ${sp.album || '?'}`;
      albums.set(key, (albums.get(key) || []).concat(sp.title));
    }
    text = [...albums.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([k, titles]) => `${k}  (${titles.length}): ${titles.join('; ')}`)
      .join('\n');
  } else {
    text = missing.map(({ sp }) => `${sp.artists.join(', ')} – ${sp.title} (${sp.album})`).join('\n');
  }
  $('#missingText').value = text;
}

function refresh() {
  const counts = { matched: 0, uncertain: 0, missing: 0 };
  rows.forEach((r) => counts[rowStatus(r)]++);
  const included = rows.filter((r) => r.include).length;
  $('#summary').textContent =
    `${rows.length} tracks: ${counts.matched} matched, ${counts.uncertain} uncertain, ${counts.missing} not found · ${included} will be added`;
  renderTable();
  renderMissing();
}

function csvEscape(v) { return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }

function downloadCsv() {
  const lines = [['artist', 'title', 'album', 'isrc', 'spotify_url'].join(',')];
  for (const { sp } of missingRows()) {
    lines.push([sp.artists.join(', '), sp.title, sp.album, sp.isrc, sp.url].map((v) => csvEscape(v || '')).join(','));
  }
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `missing - ${playlistMeta?.name || 'playlist'}.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------------------------------------------------------------- actions

async function fetchAndMatch() {
  const id = parsePlaylistId($('#playlistInput').value.trim());
  if (!id) return alertMsg('That does not look like a Spotify playlist link or ID.');
  sessionStorage.setItem('s2n.playlist', $('#playlistInput').value.trim());
  saveSettings();
  const btn = $('#matchBtn');
  btn.disabled = true;
  try {
    await nd('ping');
    $('#progressBar').textContent = 'Loading Spotify playlist…';
    $('#progressWrap').classList.remove('d-none');
    try {
      playlistMeta = await fetchPlaylist(id);
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        e.message += ' — Spotify development-mode apps can only read playlists you own or collaborate on '
          + '(not Spotify-made editorial/algorithmic ones). Copy it into your own playlist first.';
      }
      throw e;
    }
    $('#plName').value = playlistMeta.name;
    rows = playlistMeta.tracks.map((sp) => ({ sp, candidates: [], selected: -1, include: false }));
    setProgress(0, rows.length);
    await runPool(rows, async (r) => {
      try {
        r.candidates = await matchTrack(r.sp);
      } catch (e) {
        console.warn('match failed', r.sp, e);
      }
      const best = r.candidates[0];
      r.selected = best && best.score >= MATCH_MAYBE ? 0 : -1;
      r.include = !!best && best.score >= MATCH_OK;
    }, setProgress);
    $('#resultsCard').classList.remove('d-none');
    $('#missingCard').classList.remove('d-none');
    refresh();
  } catch (e) {
    alertMsg(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function createPlaylist() {
  const name = $('#plName').value.trim();
  if (!name) return alertMsg('Enter a playlist name.');
  const songIds = rows.filter((r) => r.include && r.selected >= 0).map((r) => r.candidates[r.selected].song.id);
  if (!songIds.length) return alertMsg('No tracks selected.');
  const btn = $('#createBtn');
  btn.disabled = true;
  const status = $('#createStatus');
  try {
    let existing = null;
    if ($('#replaceExisting').checked) {
      const r = await nd('getPlaylists');
      existing = (r.playlists?.playlist || []).find((p) => p.name === name && p.owner === $('#ndUser').value.trim());
    }
    const params = existing ? { playlistId: existing.id, songId: songIds } : { name, songId: songIds };
    const r = await nd('createPlaylist', params, true);
    const plId = existing?.id || r.playlist?.id;
    if (plId && playlistMeta?.url) {
      await nd('updatePlaylist', { playlistId: plId, comment: `Imported from Spotify: ${playlistMeta.url}` }, true).catch(() => {});
    }
    const base = $('#ndUrl').value.trim().replace(/\/+$/, '');
    status.replaceChildren(el('div', { className: 'alert alert-success mb-0' },
      `${existing ? 'Updated' : 'Created'} "${name}" with ${songIds.length} tracks. `,
      plId ? el('a', { href: `${base}/app/#/playlist/${plId}/show`, target: '_blank', textContent: 'Open in Navidrome' }) : null));
  } catch (e) {
    status.replaceChildren(el('div', { className: 'alert alert-danger mb-0', textContent: e.message }));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- wire up

async function init() {
  loadSettings();
  try { await handleSpotifyCallback(); } catch (e) { alertMsg(e.message); }
  updateSpotifyStatus();

  if (!window.isSecureContext) {
    alertMsg('This page must be served over https or from http://127.0.0.1 (Spotify login needs WebCrypto).', 'warning');
  }

  $('#spotifyLogin').onclick = () => spotifyLogin().catch((e) => alertMsg(e.message));
  $('#spotifyLogout').onclick = () => { LS.del('spToken'); updateSpotifyStatus(); };
  $('#ndTest').onclick = async () => {
    $('#ndStatus').textContent = '…';
    try {
      const r = await nd('ping');
      saveSettings();
      $('#ndStatus').textContent = `ok (${r.type || 'subsonic'} ${r.serverVersion || r.version})`;
      $('#ndStatus').className = 'ms-2 small-muted text-success';
    } catch (e) {
      $('#ndStatus').textContent = e.message;
      $('#ndStatus').className = 'ms-2 small-muted text-danger';
    }
  };
  $('#remember').onchange = () => { if (!$('#remember').checked) { const n = LS.get('nd') || {}; delete n.token; delete n.salt; LS.set('nd', n); } };
  $('#matchBtn').onclick = fetchAndMatch;
  $('#playlistInput').onkeydown = (e) => { if (e.key === 'Enter') fetchAndMatch(); };
  $('#createBtn').onclick = createPlaylist;
  $('#filters').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $('#filters .active').classList.remove('active');
    b.classList.add('active');
    renderTable();
  };
  document.querySelectorAll('input[name=missingView]').forEach((r) => (r.onchange = renderMissing));
  $('#copyMissing').onclick = () => navigator.clipboard.writeText($('#missingText').value);
  $('#csvMissing').onclick = downloadCsv;
}

if (typeof document !== 'undefined') init();
if (typeof module !== 'undefined') module.exports = { md5, norm, cleanTitle, scoreSong, parsePlaylistId };
