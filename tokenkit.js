/* TokenKit: shared pieces of the Token Printer and Game mode.
 * Scryfall search, spoken-phrase parsing, push-to-talk, and drawing tokens for a 384-dot thermal printer.
 * Card data and images: Scryfall (scryfall.com). Card images and text ™ & © Wizards of the Coast.
 */
window.TokenKit = (() => {
const W = 384;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const API = 'https://api.scryfall.com';

/* ---------- Scryfall (polite: ~10 requests a second at most) ---------- */
let lastCall = 0;
async function sf(path) {
  const wait = lastCall + 110 - Date.now(); if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const r = await fetch(path.startsWith('http') ? path : API + path, {headers:{Accept:'application/json'}});
  const j = await r.json();
  if (j.object === 'error') { const e = new Error(j.details || 'Scryfall error'); e.status = j.status; throw e; }
  return j;
}
const faces = c => (c.card_faces && !c.image_uris) ? c.card_faces.map(f => ({...f, artist: f.artist || c.artist})) : [c];
const ptOf = f => f.power != null ? `${f.power}/${f.toughness}` : '';

const COLORS = {white:'w', blue:'u', black:'b', red:'r', green:'g', colorless:'c'};
function buildQuery(s) {
  let q = 't:token', cols = '';
  s = s.replace(/(^|\s)(\d+|\*|x)\s*\/\s*(\d+|\*|x)(?=\s|$)/i, (m, a, p, t) => { if (/\d/.test(p)) q += ` pow=${p}`; if (/\d/.test(t)) q += ` tou=${t}`; return ' '; });
  s = s.replace(/\b(white|blue|black|red|green|colorless)\b/gi, w => { cols += COLORS[w.toLowerCase()]; return ' '; });
  if (cols) q += ` c=${cols.includes('c') ? 'c' : cols}`;
  for (let w of s.split(/\s+/)) { w = w.replace(/[^\p{L}\p{N}'-]/gu, ''); if (w) q += ` (${w} or t:${w} or kw:${w})`; }
  return q;
}


// Search for tokens. mode 'token' = by name/type/P-T, 'card' = tokens made by a named card.
async function search(text, mode = 'token') {
  if (mode === 'card') {
    const card = await sf('/cards/named?fuzzy=' + encodeURIComponent(text));
    const parts = (card.all_parts || []).filter(p => p.component === 'token' && p.id !== card.id);
    const list = [];
    for (const p of parts) list.push(await sf(p.uri));
    return {list, next: null, total: list.length, card};
  }
  const r = await sf(`/cards/search?q=${encodeURIComponent(buildQuery(text))}&include_extras=true&unique=art&order=name`);
  return {list: r.data, next: r.has_more ? r.next_page : null, total: r.total_cards};
}

/* ---------- drawing ---------- */
function mk(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); return c; }
const imgCache = new Map();
function loadImg(url) {
  if (!imgCache.has(url)) imgCache.set(url, new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error('image')); i.src = url; }));
  return imgCache.get(url);
}

function ditherInto(img, w, h, o) {
  const c = mk(w, h), x = c.getContext('2d');
  x.drawImage(img, 0, 0, w, h);
  const id = x.getImageData(0, 0, w, h), d = id.data, g = new Float32Array(w * h);
  const k = (100 + (o.ct || 0)) / 100, br = o.br || 0;
  for (let i = 0; i < g.length; i++) { const a = d[i*4+3] / 255; const v = (d[i*4]*.299 + d[i*4+1]*.587 + d[i*4+2]*.114) * a + 255 * (1 - a); g[i] = Math.max(0, Math.min(255, (v - 128) * k + 128 + br)); }
  const add = (xx, yy, v) => { if (xx >= 0 && xx < w && yy < h) g[yy * w + xx] += v; };
  for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) {
    const i = y * w + xx, o = g[i], n = o < 128 ? 0 : 255, e = o - n;
    d[i*4] = d[i*4+1] = d[i*4+2] = n; d[i*4+3] = 255;
    if (o.dither === 'atkinson') { const f = e / 8; add(xx+1,y,f); add(xx+2,y,f); add(xx-1,y+1,f); add(xx,y+1,f); add(xx+1,y+1,f); add(xx,y+2,f); }
    else { add(xx+1,y,e*7/16); add(xx-1,y+1,e*3/16); add(xx,y+1,e*5/16); add(xx+1,y+1,e/16); }
  }
  x.putImageData(id, 0, 0);
  return c;
}
function threshold(c) {
  const x = c.getContext('2d'), id = x.getImageData(0, 0, c.width, c.height), p = id.data;
  for (let i = 0; i < p.length; i += 4) { const v = (p[i]*.299 + p[i+1]*.587 + p[i+2]*.114) < 150 ? 0 : 255; p[i] = p[i+1] = p[i+2] = v; p[i+3] = 255; }
  x.putImageData(id, 0, 0); return c;
}

/* rich text with {T}, {W}, {2} style symbols drawn as little circles */
function richLines(ctx, text, size, maxW) {
  const lines = [];
  for (const para of String(text || '').split('\n')) {
    const toks = para.split(/(\{[^}]+\}|\s+)/).filter(Boolean);
    let line = [], wsum = 0;
    const tw = t => /^\{.+\}$/.test(t) ? size * 1.05 : ctx.measureText(t).width;
    for (const t of toks) {
      const w = tw(t);
      if (wsum + w > maxW && line.length && !/^\s+$/.test(t)) { while (line.length && /^\s+$/.test(line[line.length - 1].t)) line.pop(); lines.push(line); line = []; wsum = 0; }
      if (!line.length && /^\s+$/.test(t)) continue;
      line.push({t, w}); wsum += w;
    }
    lines.push(line); lines.push(null); // null = paragraph gap
  }
  if (lines[lines.length - 1] === null) lines.pop();
  return lines;
}
function drawRich(ctx, lines, x0, y, size, lh) {
  for (const line of lines) {
    if (line === null) { y += lh * 0.35; continue; }
    let x = x0;
    for (const {t, w} of line) {
      if (/^\{.+\}$/.test(t)) {
        const r = size * 0.46, cx = x + w / 2, cy = y - size * 0.34;
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
        const inner = t.slice(1, -1).replace('/', '');
        ctx.save(); ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `700 ${Math.round(size * (inner.length > 1 ? 0.5 : 0.62))}px "DM Sans", sans-serif`;
        ctx.fillText(inner === 'T' ? '↷' : inner, cx, cy + size * 0.22); ctx.restore();
      } else ctx.fillText(t, x, y);
      x += w;
    }
    y += lh;
  }
  return y;
}
function fitFont(ctx, text, weight, size, family, maxW) {
  for (; size > 12; size--) { ctx.font = `${weight} ${size}px ${family}`; if (ctx.measureText(text).width <= maxW) break; }
  return size;
}
function rrect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }

async function layoutClean(f, o) {
  const c = mk(W, 1600), x = c.getContext('2d'), pad = 12, inner = W - pad * 2;
  x.fillStyle = '#000'; x.strokeStyle = '#000'; x.textBaseline = 'alphabetic'; x.textAlign = 'left';
  let y = pad + 6;
  // name
  const ns = fitFont(x, f.name, 700, 34, '"Cinzel", serif', inner - 12);
  y += ns; x.fillText(f.name, pad + 6, y); y += 12;
  // art
  let artOk = true;
  if (o.art && f.image_uris?.art_crop) {
    try {
      const img = await loadImg(f.image_uris.art_crop);
      const aw = inner, ah = Math.round(img.height * aw / img.width);
      x.drawImage(ditherInto(img, aw, ah, o), pad, y);
      x.lineWidth = 2; x.strokeRect(pad + 1, y + 1, aw - 2, ah - 2);
      y += ah + 10;
    } catch (e) { artOk = false; }
  }
  // type line
  const tl = (f.type_line || '').replace(/^Token\s+/, '');
  const ts = fitFont(x, tl, 700, 21, '"DM Sans", sans-serif', inner - 12);
  y += ts; x.fillText(tl, pad + 6, y); y += 8;
  x.lineWidth = 2; x.beginPath(); x.moveTo(pad, y); x.lineTo(W - pad, y); x.stroke(); y += 8;
  // rules text
  const size = 21, lh = Math.round(size * 1.28);
  x.font = `400 ${size}px "DM Sans", sans-serif`;
  if (f.oracle_text) { y += size; y = drawRich(x, richLines(x, f.oracle_text, size, inner - 12), pad + 6, y, size, lh) - lh + 10; }
  if (f.flavor_text) {
    x.font = `italic 400 ${size - 3}px "DM Sans", sans-serif`;
    y += size; y = drawRich(x, richLines(x, f.flavor_text, size - 3, inner - 12), pad + 6, y, size - 3, lh - 3) - lh + 10;
  }
  // footer: credit + P/T
  const pt = o.pt || ptOf(f);
  const minH = o.cardh ? Math.round(W * 88 / 63) : 0;
  let foot = Math.max(y + 12, minH - 64);
  x.font = '400 13px "DM Sans", sans-serif';
  x.fillText(`Illus. ${f.artist || 'unknown'}`, pad + 6, foot + 22);
  x.fillText('™ & © Wizards of the Coast', pad + 6, foot + 40);
  if (pt) {
    x.font = '700 32px "DM Sans", sans-serif';
    const bw = Math.max(86, x.measureText(pt).width + 30), bx = W - pad - bw;
    x.lineWidth = 3; rrect(x, bx, foot, bw, 48, 10); x.fillStyle = '#fff'; x.fill(); x.stroke();
    x.fillStyle = '#000'; x.textAlign = 'center'; x.fillText(pt, bx + bw / 2, foot + 36); x.textAlign = 'left';
  }
  const H = foot + 58;
  x.lineWidth = 3; rrect(x, 2, 2, W - 4, H - 4, 14); x.stroke();
  const out = mk(W, H); out.getContext('2d').drawImage(c, 0, 0);
  return {canvas: threshold(out), artOk};
}

async function layoutFull(f, o) {
  const url = f.image_uris?.large || f.image_uris?.normal;
  const img = await loadImg(url);
  const h = Math.round(img.height * W / img.width);
  const c = ditherInto(img, W, h, o);
  return {canvas: c, artOk: true};
}


// Render a token face for printing. o: {layout:'full'|'clean', art, cardh, dither, br, ct, pt}
// Falls back to the clean text layout if the card image can't be used.
async function render(f, o = {}) {
  o = {layout: 'full', art: true, cardh: true, dither: 'floyd', br: 0, ct: 10, pt: '', ...o};
  if (document.fonts) await document.fonts.ready;
  try { return o.layout === 'clean' ? await layoutClean(f, o) : await layoutFull(f, o); }
  catch (e) { const r = await layoutClean(f, {...o, art: false}); r.artOk = false; return r; }
}

/* ---------- speech ---------- */
const NUM = {zero:0,one:1,won:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,single:1,double:2,triple:3};
const FILLER = new Set('print make create me a an the token tokens please give i want need and get some copies copy times of with that is it can you could would like hey okay ok'.split(' '));
const IRREG = {elves:'elf', wolves:'wolf', dwarves:'dwarf', faeries:'faerie', fairies:'faerie', mice:'mouse', men:'man', octopi:'octopus', thopters:'thopter', zombies:'zombie', soldiers:'soldier'};
const singular = w => IRREG[w] || (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w);

function parseSpeech(raw) {
  let t = ' ' + raw.toLowerCase().replace(/[^\p{L}\p{N}\/\s-]/gu, ' ').replace(/-/g, ' ') + ' ';
  const autoPrint = /\bprint\b/.test(t);
  t = t.replace(/\b(zero|one|won|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|single|double|triple)\b/g, w => ' ' + NUM[w] + ' ');
  // "two to two" / "two too two" → 2 2
  t = t.replace(/(\d+)\s+(?:to|too)\s+(\d+)/g, '$1 $2');
  // explicit power/toughness: "1 slash 1", "1 by 1", "1 over 1", "1/1"
  t = t.replace(/(\d+)\s*(?:\/|slash|by|over)\s*(\d+)/g, ' $1/$2 ');
  // card mode: "tokens from X", "tokens made by X", "what does X make"
  let m = t.match(/^\s*(?:print\s+)?(?:the\s+)?(?:tokens?\s+)?(?:from|made by|for|that)\s+(.+?)\s*(?:makes?)?\s*$/) || t.match(/^\s*what (?:tokens? )?does (.+?) make\s*$/);
  if (m && !/^\d/.test(m[1].trim())) return {mode:'card', query:m[1].trim(), copies:0, autoPrint, words:[]};
  let pt = '', copies = 0;
  const words = [];
  const toks = t.trim().split(/\s+/);
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i];
    if (/^\d+\/\d+$/.test(w)) { pt = w; continue; }
    if (/^\d+$/.test(w)) {
      // a run of numbers: last two are power/toughness, one before that is copies
      const run = [w]; while (/^\d+$/.test(toks[i + 1] || '')) run.push(toks[++i]);
      if (run.length >= 2 && !pt) { pt = run.slice(-2).join('/'); if (run.length >= 3) copies = +run[run.length - 3]; }
      else copies = +run[run.length - 1];
      continue;
    }
    if (!FILLER.has(w)) words.push(singular(w));
  }
  return {mode:'token', query:[pt, ...words].filter(Boolean).join(' '), copies: Math.min(20, copies), autoPrint, words};
}
function bestMatch(arr, words) {
  const w = words.filter(x => !COLORS[x]), want = w.join(' '), n = c => c.name.toLowerCase();
  return arr.find(c => n(c) === want)
    || arr.find(c => w.some((_, i) => w.slice(i).join(' ') === n(c) || w.slice(0, w.length - i).join(' ') === n(c)))
    || arr.find(c => w.includes(n(c)))
    || arr[0];
}


/* ---------- push-to-talk ----------
 * createPTT(button, {onStart, onText(text), onRelease, onDone(text, blocked), onError(message)})
 * Hold to talk: chirp + buzz on press and release, keeps listening while held (Android stops on pauses),
 * keeps the mic open 0.7 s after release so the last word isn't clipped, then calls onDone exactly once.
 */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let actx = null;
function chirp(up) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const t = actx.currentTime, o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(up ? 620 : 900, t);
    o.frequency.exponentialRampToValueAtTime(up ? 980 : 520, t + 0.12);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    o.connect(g).connect(actx.destination);
    o.start(t); o.stop(t + 0.18);
  } catch (err) {}
  try { navigator.vibrate && navigator.vibrate(up ? 30 : [20, 50, 20]); } catch (err) {}
  window.__chirps = (window.__chirps || '') + (up ? '↑' : '↓');
}
// Android repeats earlier words inside later results, so merge instead of appending.
function joinResults(results) {
  let out = '';
  for (const r of results) {
    const t = r[0].transcript.trim(), lo = out.toLowerCase(), tl = t.toLowerCase();
    if (!t) continue;
    if (tl.startsWith(lo)) out = t;
    else if (!lo.includes(tl)) out = (out + ' ' + t).trim();
  }
  return out;
}
function createPTT(mic, h = {}) {
  if (!SR) return null;
  const call = (k, ...a) => { try { h[k] && h[k](...a); } catch (e) { console.error(e); } };
  const android = /Android/i.test(navigator.userAgent);
  let rec = null, session = 0, holding = false, st = null;
  const kill = r => { if (!r) return; r.onresult = r.onend = r.onerror = null; try { r.abort(); } catch (err) {} };

  function listen(s) {
    const r = rec = new SR();
    r.lang = 'en-US'; r.interimResults = true; r.maxAlternatives = 1;
    r.continuous = !android;         // Android's continuous mode duplicates text
    const began = Date.now();
    r.onresult = ev => { if (s.id !== session) return; s.heard = (s.prefix + ' ' + joinResults(ev.results)).trim(); call('onText', s.heard); };
    r.onerror = ev => {
      if (s.id !== session) return;
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') { s.blocked = true; call('onError', 'Microphone blocked. Allow it for this site in Chrome settings.'); }
      else if (ev.error === 'network') { s.blocked = true; call('onError', 'Voice needs an internet connection.'); }
    };
    r.onend = () => {
      if (s.id !== session) return;
      if (holding && !s.blocked && s.restarts < 30) {
        s.prefix = s.heard; s.restarts++;
        setTimeout(() => { if (s.id === session && holding) listen(s); }, Math.max(0, 250 - (Date.now() - began)));
        return;
      }
      finish(s);
    };
    try { r.start(); } catch (err) { s.blocked = true; finish(s); }
  }
  function finish(s) {
    if (s.done || s.id !== session) return;
    s.done = true; clearTimeout(s.timer); clearTimeout(s.grace);
    kill(rec); rec = null;
    mic.classList.remove('on'); holding = false;
    call('onDone', s.heard.trim(), s.blocked);
  }
  const start = e => {
    e.preventDefault(); e.stopPropagation();
    if (holding) return;
    kill(rec); rec = null;
    holding = true; mic.classList.add('on'); chirp(true);
    try { mic.setPointerCapture(e.pointerId); } catch (err) {}
    st = {id: ++session, prefix: '', heard: '', done: false, restarts: 0, blocked: false, timer: 0};
    call('onStart');
    listen(st);
  };
  const stop = e => {
    if (e) e.stopPropagation();
    if (!holding) return;
    holding = false; mic.classList.remove('on'); chirp(false);
    const s = st;
    call('onRelease');
    s.grace = setTimeout(() => { if (s.id === session && !s.done && rec) try { rec.stop(); } catch (err) {} }, 700);
    s.timer = setTimeout(() => finish(s), 4000);
  };
  mic.addEventListener('pointerdown', start);
  mic.addEventListener('pointerup', stop);
  mic.addEventListener('pointercancel', stop);
  mic.addEventListener('click', e => e.stopPropagation());
  mic.addEventListener('contextmenu', e => e.preventDefault());
  mic.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) start(e); });
  mic.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') stop(e); });
  return {get listening() { return holding; }};
}

return {W, sf, faces, ptOf, buildQuery, search, render, mk, loadImg, parseSpeech, bestMatch, createPTT, chirp,
  get speechSupported() { return !!SR; }};
})();
