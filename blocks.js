/* Blocks: drawing Pocket Print items (text, image, QR code, line, space) for a 384-dot thermal printer.
 * Blocks.compose(list) → one black-and-white canvas, ready for ThermalPrinter.print().
 */
window.Blocks = (() => {
const W = 384;
let onLoad = () => {};
const FONTS = [['DM Sans','Clean'],['Archivo Black','Chunky'],['Playfair Display','Serif'],['DM Mono','Typewriter'],['Caveat','Handwritten']];
const DEFAULTS = {
  text: () => ({type:'text', text:'', size:32, font:'DM Sans', bold:false, align:'left', invert:false, sideways:false}),
  image: () => ({type:'image', src:'', scale:100, dither:'floyd', bright:0, contrast:0, invert:false, rotate:0}),
  qr: () => ({type:'qr', text:'https://', size:70}),
  line: () => ({type:'line', style:'dashed', thick:3}),
  space: () => ({type:'space', h:40})
};

/* ---------- images ---------- */
const imgCache = {};
function getImg(b) {
  if (!b.src) return null;
  const c = imgCache[b.id];
  if (c && c.src === b.src) return c.ok ? c.img : null;
  const img = new Image();
  const entry = {src:b.src, img, ok:false};
  imgCache[b.id] = entry;
  img.onload = () => { entry.ok = true; onLoad(); };
  img.src = b.src;
  return null;
}
function shrink(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => {
        const max = 1000, s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(img, 0, 0, c.width, c.height);
        res(c.toDataURL('image/jpeg', .9));
      };
      img.onerror = rej; img.src = r.result;
    };
    r.onerror = rej; r.readAsDataURL(file);
  });
}

/* ---------- rendering ---------- */
function mk(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); return c; }

function threshold(c, lvl = 150) {
  const x = c.getContext('2d'), d = x.getImageData(0, 0, c.width, c.height), p = d.data;
  for (let i = 0; i < p.length; i += 4) { const v = (p[i]*.299 + p[i+1]*.587 + p[i+2]*.114) < lvl ? 0 : 255; p[i] = p[i+1] = p[i+2] = v; p[i+3] = 255; }
  x.putImageData(d, 0, 0); return c;
}

function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    if (!para) { out.push(''); continue; }
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      const test = line + word;
      if (ctx.measureText(test).width > maxW && line.trim()) { out.push(line.trimEnd()); line = word.trimStart(); }
      else line = test;
      while (ctx.measureText(line).width > maxW && line.length > 1) {
        let k = line.length - 1;
        while (k > 1 && ctx.measureText(line.slice(0, k)).width > maxW) k--;
        out.push(line.slice(0, k)); line = line.slice(k);
      }
    }
    out.push(line);
  }
  return out;
}

function fontStr(b) { const wt = b.font === 'Caveat' ? 600 : (b.bold ? 700 : 400); return `${wt} ${b.size}px "${b.font}", sans-serif`; }

function renderText(b) {
  const pad = 4, lh = Math.round(b.size * 1.2);
  const m = mk(1, 1).getContext('2d'); m.font = fontStr(b);
  const lines = b.sideways ? String(b.text || ' ').split('\n') : wrap(m, b.text || ' ', W - pad * 2);
  const tw = b.sideways ? Math.max(...lines.map(l => m.measureText(l).width)) + pad * 2 : W;
  const th = lines.length * lh + pad * 2;
  const t = mk(tw, th), x = t.getContext('2d');
  if (b.invert) { x.fillStyle = '#000'; x.fillRect(0, 0, t.width, t.height); }
  x.fillStyle = b.invert ? '#fff' : '#000'; x.font = fontStr(b); x.textBaseline = 'alphabetic';
  const al = b.align;
  x.textAlign = al === 'center' ? 'center' : al === 'right' ? 'right' : 'left';
  const ax = al === 'center' ? t.width / 2 : al === 'right' ? t.width - pad : pad;
  lines.forEach((l, i) => x.fillText(l, ax, pad + i * lh + b.size * .92));
  if (!b.sideways) return threshold(t);
  const s = Math.min(1, W / th);
  const o = mk(W, tw * s), ox = o.getContext('2d');
  const x0 = (W - th * s) / 2;
  ox.translate(x0 + th * s, 0); ox.rotate(Math.PI / 2); ox.scale(s, s); ox.drawImage(t, 0, 0);
  return threshold(o);
}

function dither(gray, w, h, mode) {
  const out = new Uint8Array(w * h);
  if (mode === 'threshold') { for (let i = 0; i < gray.length; i++) out[i] = gray[i] < 128 ? 1 : 0; return out; }
  const g = Float32Array.from(gray);
  const add = (x, y, v) => { if (x >= 0 && x < w && y < h) g[y * w + x] += v; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, old = g[i], nv = old < 128 ? 0 : 255, e = old - nv;
    out[i] = nv ? 0 : 1;
    if (mode === 'atkinson') { const f = e / 8; add(x+1,y,f); add(x+2,y,f); add(x-1,y+1,f); add(x,y+1,f); add(x+1,y+1,f); add(x,y+2,f); }
    else { add(x+1,y,e*7/16); add(x-1,y+1,e*3/16); add(x,y+1,e*5/16); add(x+1,y+1,e/16); }
  }
  return out;
}

function renderImage(b) {
  const img = getImg(b);
  if (!img) {
    const c = mk(W, 90), x = c.getContext('2d');
    x.strokeStyle = '#000'; x.setLineDash([6, 6]); x.lineWidth = 2; x.strokeRect(8, 8, W - 16, 74);
    x.fillStyle = '#000'; x.font = '20px "DM Sans", sans-serif'; x.textAlign = 'center'; x.fillText(b.src ? 'Loading image…' : 'Choose a picture', W / 2, 52);
    return threshold(c);
  }
  const rot = ((b.rotate % 360) + 360) % 360, side = rot === 90 || rot === 270;
  const iw = side ? img.height : img.width, ih = side ? img.width : img.height;
  const w = Math.round(W * b.scale / 100), h = Math.round(ih * w / iw);
  const t = mk(w, h), x = t.getContext('2d');
  x.translate(w / 2, h / 2); x.rotate(rot * Math.PI / 180);
  const dw = side ? h : w, dh = side ? w : h;
  x.drawImage(img, -dw / 2, -dh / 2, dw, dh);
  const d = x.getImageData(0, 0, w, h).data, gray = new Float32Array(w * h);
  const c = (100 + Number(b.contrast)) / 100, br = Number(b.bright);
  for (let i = 0; i < gray.length; i++) {
    let v = d[i*4]*.299 + d[i*4+1]*.587 + d[i*4+2]*.114;
    v = (v - 128) * c + 128 + br;
    if (b.invert) v = 255 - v;
    gray[i] = Math.max(0, Math.min(255, v));
  }
  const bits = dither(gray, w, h, b.dither);
  const o = mk(W, h), ox = o.getContext('2d'), od = ox.getImageData(0, 0, W, h), p = od.data, x0 = Math.floor((W - w) / 2);
  for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) if (bits[y * w + xx]) { const j = (y * W + xx + x0) * 4; p[j] = p[j+1] = p[j+2] = 0; }
  ox.putImageData(od, 0, 0);
  return o;
}

function renderQR(b) {
  if (!window.qrcode) { const c = mk(W, 60), x = c.getContext('2d'); x.fillStyle = '#000'; x.font = '18px sans-serif'; x.textAlign = 'center'; x.fillText('QR needs an internet connection', W/2, 36); return threshold(c); }
  if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs['UTF-8']) qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
  const q = qrcode(0, 'M'); q.addData(b.text || ' '); q.make();
  const n = q.getModuleCount(), cell = Math.max(1, Math.floor(W * b.size / 100 / (n + 2)));
  const size = cell * (n + 2), c = mk(W, size), x = c.getContext('2d'), x0 = Math.floor((W - size) / 2);
  x.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) x.fillRect(x0 + (k + 1) * cell, (r + 1) * cell, cell, cell);
  return c;
}

function renderLine(b) {
  const t = Number(b.thick), c = mk(W, t + 20), x = c.getContext('2d');
  x.strokeStyle = '#000'; x.lineWidth = t;
  if (b.style === 'dashed') x.setLineDash([14, 8]); else if (b.style === 'dotted') x.setLineDash([t, t * 2]);
  x.beginPath(); x.moveTo(8, 10 + t / 2); x.lineTo(W - 8, 10 + t / 2); x.stroke();
  return threshold(c);
}

const R = {text:renderText, image:renderImage, qr:renderQR, line:renderLine, space:b => mk(W, b.h)};

function compose(list) {
  const parts = list.map(b => { try { return R[b.type](b); } catch (e) { console.error(e); return mk(W, 1); } });
  const H = Math.max(1, parts.reduce((s, c) => s + c.height, 0));
  const out = mk(W, H), x = out.getContext('2d');
  let y = 0; for (const p of parts) { x.drawImage(p, 0, y); y += p.height; }
  return out;
}


return {W, FONTS, DEFAULTS, compose, shrink, mk, threshold, render: b => R[b.type](b),
  set onImageLoad(f) { onLoad = f; }};
})();
