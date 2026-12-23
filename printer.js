/* ThermalPrinter: talks to cheap 57mm Bluetooth thermal printers from Chrome (Web Bluetooth).
 * Supports: Funny Print LX family (LX-D01…), classic "cat printers" (GB0x/MX0x…), generic ESC/POS.
 * Funny Print LX protocol details from Dejniel/TiMini-Print (Apache-2.0).
 *
 * Usage:
 *   ThermalPrinter.on('status', text => …); ThermalPrinter.on('progress', fraction => …);
 *   await ThermalPrinter.connect({proto:'auto'});
 *   await ThermalPrinter.print(canvas384wide, {darkness:4, feed:80, flip:false});
 */
window.ThermalPrinter = (() => {
  const W = 384, BYTES = 48;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const SERVICES = [0xffe6, 0xffe5, 0xae30, 0xaf30, 0xae00, 0xae3a, 0xff00, 0xff10, 0xffe0, 0xfff0, 0xfee7, 0x18f0, 0xabf0, 0xff80,
    '49535343-fe7d-4ae5-8fa9-9fafd205e455', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', '0000ae3b-0000-1000-8000-00805f9b34fb',
    '6e400001-b5a3-f393-e0a9-e50e24dcca9e'];
  const ENERGY = [6000, 9000, 12000, 16000, 21000, 28000, 38000, 50000];
  const handlers = {status: [], progress: [], connection: [], info: []};
  const emit = (ev, v) => handlers[ev].forEach(f => { try { f(v); } catch (e) {} });

  let dev = null, tx = null, proto = null, paused = false, chunk = 120, busy = false, info = '';

  // Credit flow control used by many ff00-service printers (Phomemo, HPRT…):
  // the printer notifies [01 n] = "you may send n more writes", [02 n] = "max n bytes per write".
  let credits = 0, creditMode = false, payloadLimit = 0, creditChars = [], creditLogs = 0;
  const rxLog = [];
  const hex = v => Array.from(v, b => b.toString(16).padStart(2, '0')).join(' ');
  let infoT = 0;
  function logRx(uuid, v) {
    rxLog.push(`${short(uuid)}: ${hex(v.slice(0, 24))}${v.length > 24 ? ' …' : ''}`);
    if (rxLog.length > 12) rxLog.shift();
    clearTimeout(infoT); infoT = setTimeout(() => emit('info', info), 150);
  }
  const onEscValue = ev => {
    const t = ev.target, v = new Uint8Array(t.value.buffer, t.value.byteOffset, t.value.byteLength);
    // only whole notifications made of [01 n] / [02 n] records count as credits
    let isCredit = v.length > 0 && v.length % 2 === 0;
    for (let i = 0; isCredit && i < v.length; i += 2) if (v[i] !== 0x01 && v[i] !== 0x02) isCredit = false;
    if (!isCredit || creditLogs++ < 3) logRx(t.uuid, v);   // keep the log for anything else the printer says
    if (!isCredit) { parseStatus(v); return; }
    for (let i = 0; i < v.length; i += 2) {
      if (v[i] === 0x01) { credits += v[i + 1]; creditMode = true; }
      else if (v[i + 1] > 0) payloadLimit = v[i + 1];
    }
  };
  // Status messages from Phomemo/HPRT-style printers: 1A <code> <value…>
  const STATUS_LEN = {0x03: 2, 0x04: 2, 0x05: 2, 0x06: 2, 0x07: 4, 0x08: 16, 0x09: 2, 0x0B: 2, 0x0D: 13, 0x0E: 2, 0x0F: 2,
    0x16: 2, 0x17: 2, 0x1D: 2, 0x20: 2, 0x35: 2, 0x36: 2, 0x3B: 6, 0x60: 2, 0x8F: 2};
  let hot = false, fault = '', lowBattery = 0;
  const wasHot = () => { try { return !!localStorage.getItem('thermal-hot-' + (dev && dev.id)); } catch (e) { return false; } };
  function parseStatus(v) {
    for (let i = 0; i + 2 < v.length + 1;) {
      if (v[i] !== 0x1A) { i++; continue; }
      const op = v[i + 1], val = v[i + 2], len = STATUS_LEN[op];
      if (!len || i + 1 + len > v.length) return;
      if (op === 0x03 && (val === 0xA8 || val === 0xA9)) {
        const was = hot; hot = val === 0xA9;
        if (hot) { try { localStorage.setItem('thermal-hot-' + (dev && dev.id), '1'); } catch (e) {} }
        if (hot) emit('status', 'The printer is too hot and paused to cool down. It will carry on by itself.');
        else if (was) emit('status', 'Printer cooled down. Carrying on…');
      } else if (op === 0x04 && [0xA1, 0xA2, 0xA3].includes(val)) {
        lowBattery = {0xA1: 10, 0xA2: 5, 0xA3: 3}[val];
        emit('status', `Printer battery is low (about ${lowBattery}%). Charge it if prints stop early.`);
      } else if (op === 0x06 && val === 0x88) fault = 'The printer is out of paper.';
      else if (op === 0x05 && val === 0x99) fault = 'The printer cover is open.';
      else if (op === 0x0B && val === 0xB8) fault = 'The print was cancelled on the printer.';
      else if (op === 0x0F && val !== 0x0C) fault = `The printer reported an error (code ${val.toString(16).toUpperCase()}).`;
      i += 1 + len;
    }
  }
  async function takeCredit() {
    if (fault) throw new Error(fault);
    if (!creditMode) return;
    let t0 = Date.now(), told = false;
    while (credits <= 0) {
      if (!tx) throw new Error('Printer disconnected');
      if (fault) throw new Error(fault);
      if (hot) t0 = Date.now();                      // cooling down: wait as long as it takes
      else if (Date.now() - t0 > 3000 && !told) { told = true; emit('status', 'Waiting for the printer…'); }
      if (!hot && Date.now() - t0 > 5000) { try { localStorage.setItem('thermal-hot-' + (dev && dev.id), '1'); } catch (e) {} }   // a long stall is usually the head cooling down
      if (Date.now() - t0 > 90000) throw new Error(lowBattery ? `The printer stopped. Its battery is low (about ${lowBattery}%): charge it and try again.` : 'The printer stopped accepting data. Try switching it off and on.');
      await sleep(10);
    }
    credits--;
  }

  // ack = wait for the printer to confirm each piece (slower, but nothing can get lost on the way)
  let ack = false;
  async function write(bytes) {
    if ((ack && tx.properties.write) || !tx.properties.writeWithoutResponse) await (tx.writeValueWithResponse ? tx.writeValueWithResponse(bytes) : tx.writeValue(bytes));
    else await tx.writeValueWithoutResponse(bytes);
  }

  /* ---------- 1-bit rows ---------- */
  function rows(canvas, msbFirst) {
    const h = canvas.height, d = canvas.getContext('2d').getImageData(0, 0, W, h).data, out = new Uint8Array(h * BYTES);
    for (let y = 0; y < h; y++) for (let x = 0; x < W; x++)
      if (d[(y * W + x) * 4] < 128) out[y * BYTES + (x >> 3)] |= msbFirst ? 0x80 >> (x & 7) : 1 << (x & 7);
    return out;
  }

  /* ---------- cat printer ---------- */
  const CRC = new Uint8Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let j = 0; j < 8; j++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 255 : (c << 1) & 255; CRC[i] = c; }
  const crc8 = d => { let c = 0; for (const b of d) c = CRC[(c ^ b) & 255]; return c; };
  const pkt = (cmd, d) => [0x51, 0x78, cmd, 0x00, d.length & 255, d.length >> 8, ...d, crc8(d), 0xFF];
  function catJob(canvas, o) {
    const e = ENERGY[o.darkness - 1] || 16000, out = [], put = a => { for (const v of a) out.push(v); };
    put(pkt(0xA3, [0])); put(pkt(0xA4, [0x33])); put(pkt(0xAF, [e & 255, e >> 8])); put(pkt(0xBE, [0]));
    put(pkt(0xA6, [0xAA,0x55,0x17,0x38,0x44,0x5F,0x5F,0x5F,0x44,0x38,0x2C]));
    const r = rows(canvas, o.flip);
    for (let y = 0; y < canvas.height; y++) put(pkt(0xA2, Array.from(r.subarray(y * BYTES, y * BYTES + BYTES))));
    if (o.feed) put(pkt(0xA1, [o.feed & 255, o.feed >> 8]));
    put(pkt(0xA6, [0xAA,0x55,0x17,0,0,0,0,0,0,0,0x17])); put(pkt(0xA3, [0]));
    return Uint8Array.from(out);
  }

  /* ---------- ESC/POS ---------- */
  // ESC/POS raster image, as small bands (GS v 0) so a slow printer never has to buffer much at once
  const BAND = 24;
  const BITS = Uint8Array.from({length: 256}, (_, v) => { let c = 0; while (v) { c += v & 1; v >>= 1; } return c; });
  function escposBands(canvas, o) {
    const h = canvas.height, r = rows(canvas, !o.flip), bands = [Uint8Array.of(0x1B, 0x40)];
    for (let y0 = 0; y0 < h; y0 += BAND) {
      const n = Math.min(BAND, h - y0), b = new Uint8Array(8 + n * BYTES), part = r.subarray(y0 * BYTES, (y0 + n) * BYTES);
      b.set([0x1D, 0x76, 0x30, 0x00, BYTES, 0, n & 255, n >> 8]);
      b.set(part, 8);
      bands.push(b);
    }
    return bands;
  }
  // Phomemo M02-style job (the S2 and other printers that use write credits), as TiMini-Print sends it:
  // init, heat level + coefficient, plain paper, uncompressed, then the whole picture as ONE raster block.
  // No pauses: the printer paces us with credits, so the paper never stops and restarts mid-picture.
  const HEAT = [[1, 100], [2, 100], [4, 100], [4, 150]];
  function phomemoJob(canvas, o) {
    const h = canvas.height, r = rows(canvas, !o.flip);
    const [dens, coef] = HEAT[Math.max(0, Math.min(3, Math.ceil(o.darkness / 2) - 1))];
    const head = [0x1B, 0x40, 0x1F, 0x11, 0x02, dens, 0x1F, 0x11, 0x37, coef, 0x1F, 0x11, 0x0B, 0x1F, 0x11, 0x35, 0x00,
      0x1D, 0x76, 0x30, 0x00, BYTES, 0, h & 255, h >> 8];
    const job = new Uint8Array(head.length + r.length);
    job.set(head); job.set(r, head.length);
    return job;
  }
  async function escposPrint(canvas, o) {
    // printers with a credit channel announce credits shortly after connecting; give them a moment
    if (creditChars.length && !creditMode) { const t0 = Date.now(); while (!creditMode && Date.now() - t0 < 1500) await sleep(20); }
    if (creditMode) { await stream(phomemoJob(canvas, o)); return; }
    // other ESC/POS printers: small bands so a printer without flow control never has to buffer much
    const bands = escposBands(canvas, o), total = bands.reduce((a, b) => a + b.length, 0);
    let sent = 0;
    for (const b of bands) {
      await stream(b, sent, total);
      sent += b.length;
      await sleep(ack ? 25 : 50);
    }
  }


  async function stream(data, done = 0, total = data.length) {
    let i = 0;
    while (i < data.length) {
      if (!tx) throw new Error('Printer disconnected');
      while (paused) await sleep(20);
      const size = proto === 'escpos' && payloadLimit ? Math.min(chunk, payloadLimit) : chunk;
      const part = data.slice(i, i + size);
      if (proto === 'escpos') await takeCredit();
      try { await write(part); } catch (e) { if (!tx) throw new Error('Printer disconnected'); if (chunk > 20) { chunk = 20; continue; } throw e; }
      i += part.length; emit('progress', (done + i) / total);
      await sleep(ack ? 1 : Math.max(2, Math.round(part.length / 12)));
    }
  }

  /* ---------- Funny Print LX ---------- */
  let lxRetry = [], lxDelay = 20, lxReady = false, lxDark = false;
  const lxWaiters = [];
  const crc16 = d => { let c = 0; for (const v of d) { c ^= v << 8; for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; } return c; };
  function lxNotify(v) {
    if (v[0] === 0x5A) {
      if (v[1] === 0x05 && v.length >= 4) lxRetry.push((v[2] << 8) | v[3]);
      if (v[1] === 0x07 && v.length >= 3) lxDelay = Math.min(500, v[2]);
      if (v[1] === 0x06) lxReady = true;
    }
    for (const w of [...lxWaiters]) if (w.match(v)) { lxWaiters.splice(lxWaiters.indexOf(w), 1); w.res(v); }
  }
  function lxWait(match, ms = 10000) {
    return new Promise((res, rej) => {
      const w = {match, res}; lxWaiters.push(w);
      setTimeout(() => { const i = lxWaiters.indexOf(w); if (i >= 0) { lxWaiters.splice(i, 1); rej(new Error("The printer didn't answer")); } }, ms);
    });
  }
  async function lxQuery(bytes, match, ms) { const p = lxWait(match, ms); await write(Uint8Array.from(bytes)); return p; }
  async function lxHandshake() {
    const st = await lxQuery([0x5A, 0x01, 0x00], v => v[0] === 0x5A && v[1] === 0x01, 6000);
    lxDark = st.length >= 4 && st[2] === 0x00 && st[3] === 0x03;
    if (st.length < 10) throw new Error("The printer didn't send its ID during the handshake.");
    const mac = Array.from(st.slice(4, 10));
    const rnd = Array.from({length:10}, () => 1 + Math.floor(Math.random() * 0xFE));
    const crcs = rnd.map(r => crc16([r, ...mac]));
    await lxQuery([0x5A, 0x0A, ...rnd], v => v[0] === 0x5A && v[1] === 0x0A, 6000);
    const ok = await lxQuery([0x5A, 0x0B, ...crcs.map(c => c >> 8)], v => v[0] === 0x5A && v[1] === 0x0B, 6000);
    if (ok[2] !== 0x01) throw new Error('The printer refused the handshake.');
  }
  async function lxPrint(canvas, o) {
    const content = rows(canvas, !o.flip);
    const total = Math.ceil(content.length / 96);
    if (lxDark) await write(Uint8Array.of(0x5A, 0x0C, Math.round((o.darkness - 1) * 6 / 7)));
    await write(Uint8Array.of(0x5A, 0x04, total >> 8, total & 255, 0x00, 0x00));
    lxRetry = []; lxReady = false;
    let i = 0, retries = 0;
    for (;;) {
      while (i < total || lxRetry.length) {
        if (!tx) throw new Error('Printer disconnected');
        if (lxRetry.length) { const r = lxRetry.shift(); if (retries++ < 10) i = Math.max(0, Math.min(r - 1, total - 1)); continue; }
        if (lxDelay) await sleep(lxDelay);
        const pk = new Uint8Array(100);
        pk[0] = 0x55; pk[1] = i >> 8; pk[2] = i & 255;
        pk.set(content.subarray(i * 96, i * 96 + 96), 3);
        await write(pk); i++;
        emit('progress', i / total);
      }
      const t0 = Date.now();
      while (!lxReady && !lxRetry.length && Date.now() - t0 < 10000) await sleep(20);
      if (lxReady) break;
      if (!lxRetry.length) throw new Error("The printer didn't confirm it received the picture.");
    }
    await lxQuery([0x5A, 0x04, total >> 8, total & 255, 0x01], v => v[0] === 0x5A && v[1] === 0x04 && v[4] === 0x01, 20000);
  }

  const onLxValue = ev => { const v = ev.target.value; lxNotify(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)); };
  const onCatValue = ev => { const v = new Uint8Array(ev.target.value.buffer); if (v[0] === 0x51 && v[1] === 0x78 && v[2] === 0xAE) paused = v[6] === 0x10; };

  /* ---------- remembering the last printer ---------- */
  const KEY = 'thermal-last-printer';
  const remember = d => { try { localStorage.setItem(KEY, JSON.stringify({id: d.id, name: d.name || ''})); } catch (e) {} };
  const lastPrinter = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; } };
  let manual = false, lastPref = 'auto', retryTimer = 0, watching = null, connecting = null, drops = 0;
  // Only one connection attempt at a time (background retries and Print can't collide).
  function setupOnce(d, pref, quiet) {
    if (connecting) return connecting;
    connecting = setup(d, pref, quiet).finally(() => { connecting = null; });
    return connecting;
  }
  // Reconnect quietly to the printer we already have, without the chooser. True if connected.
  async function resume() {
    if (tx) return true;
    if (!dev) return false;
    clearTimeout(retryTimer); manual = false;
    emit('status', `Reconnecting to ${dev.name || 'printer'}…`);
    for (let i = 0; i < 3; i++) {
      try { await setupOnce(dev, lastPref); return true; } catch (e) { if (tx) return true; await sleep(700 + i * 500); }
    }
    emit('status', `Couldn't reach ${dev.name || 'the printer'}. Is it on?`);
    return false;
  }

  /* ---------- connect ---------- */
  // usual ESC/POS write characteristics, most likely first
  const ESCPOS_WRITE = ['ff02', '2af1', 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', '49535343-8841-43f4-a8d4-ecbe34729bb3', 'ae01', 'fff2', 'ffe1', 'ff01'];
  const short = u => u.startsWith('0000') && u.endsWith('-0000-1000-8000-00805f9b34fb') ? u.slice(4, 8) : u;
  const canWrite = c => c.properties.write || c.properties.writeWithoutResponse;

  async function connect(opts = {}) {
    if (!navigator.bluetooth) throw new Error(/iPhone|iPad/.test(navigator.userAgent)
      ? "iPhone browsers can't use Bluetooth printers. Try the Bluefy browser, or Chrome on Android."
      : "This browser can't use Bluetooth. Open the page in Chrome, from its https:// link.");
    const pref = opts.proto || 'auto';
    emit('status', 'Choose your printer from the list…');
    let d;
    try {
      d = await navigator.bluetooth.requestDevice({acceptAllDevices: true, optionalServices: SERVICES});
    } catch (e) { emit('status', 'Not connected'); if (e.name === 'NotFoundError') return false; throw e; }
    await setup(d, pref);
    return true;
  }

  // Connect to a device we already have permission for, and work out how to talk to it.
  async function setup(d, pref, quiet) {
    const say = t => { if (!quiet) emit('status', t); };
    dev = d; lastPref = pref; manual = false; clearTimeout(retryTimer);
    if (!d.__tpBound) {
      d.__tpBound = true;
      d.addEventListener('gattserverdisconnected', () => {
        if (d !== dev) return;
        tx = null; drops++; emit('connection', false);
        if (manual) { emit('status', 'Disconnected'); return; }
        // Many printers drop the link after each print to save power: reconnect quietly in the background.
        autoRetry(d, 0);
      });
    }
    say(`Connecting to ${d.name || 'printer'}…`);
    let server;
    try { server = await d.gatt.connect(); }
    catch (e) { throw new Error(`Couldn't connect to ${d.name || 'the printer'}. Is it switched on and nearby?`); }
    let svcs = []; try { svcs = await server.getPrimaryServices(); } catch (e) {}
    const found = [];
    for (const s of svcs) { let chars = []; try { chars = await s.getCharacteristics(); } catch (e) {} found.push({s, chars}); }
    info = [`Name: ${dev.name || '(no name)'}`, ...(found.length ? [] : ['No known printer services found.']),
      ...found.flatMap(({s, chars}) => [`Service ${s.uuid}`, ...chars.map(c => `  char ${c.uuid} [${['read','write','writeWithoutResponse','notify','indicate'].filter(k => c.properties[k]).join(',')}]`)])].join('\n');

    let lxTx = null, lxRx = null, cat = null, gen = null;
    for (const {s, chars} of found) {
      const su = short(s.uuid);
      for (const c of chars) {
        const u = short(c.uuid);
        if (u === 'ffe1' && canWrite(c)) lxTx = c;
        if (u === 'ffe2' && (c.properties.notify || c.properties.indicate)) lxRx = c;
      }
      if ((su === 'ae30' || su === 'af30') && !cat) {
        const t = chars.find(c => short(c.uuid) === su.slice(0, 2) + '01');
        if (t) cat = {tx: t, rx: chars.find(c => short(c.uuid) === su.slice(0, 2) + '02')};
      }
      for (const c of chars) if (canWrite(c)) {
        const rank = ESCPOS_WRITE.indexOf(short(c.uuid));
        const r = rank < 0 ? 99 : rank;
        if (!gen || r < gen.rank) gen = {c, rank: r};
      }
    }
    if (lxTx && lxRx && (pref === 'lx' || (pref === 'auto' && !cat))) {
      proto = 'lx'; tx = lxTx;
      await lxRx.startNotifications();
      lxRx.removeEventListener('characteristicvaluechanged', onLxValue);
      lxRx.addEventListener('characteristicvaluechanged', onLxValue);
      say('Saying hello to the printer…');
      await lxHandshake();
    } else if (cat && (pref === 'auto' || pref === 'cat')) {
      proto = 'cat'; tx = cat.tx;
      if (cat.rx) try {
        await cat.rx.startNotifications();
        cat.rx.removeEventListener('characteristicvaluechanged', onCatValue);
        cat.rx.addEventListener('characteristicvaluechanged', onCatValue);
      } catch (e) {}
    } else if (gen && (pref === 'auto' || pref === 'escpos')) {
      proto = 'escpos'; tx = gen.c;
      credits = 0; creditMode = false; payloadLimit = 0; rxLog.length = 0; creditLogs = 0; hot = false; fault = ''; lowBattery = 0;
      creditChars = (found.find(f => f.chars.includes(gen.c))?.chars || []).filter(c => c.properties.notify || c.properties.indicate);
      for (const c of creditChars) {
        try { await c.startNotifications(); c.removeEventListener('characteristicvaluechanged', onEscValue); c.addEventListener('characteristicvaluechanged', onEscValue); } catch (e) {}
      }
      await sleep(400);   // initial credits usually arrive right after subscribing
    } else {
      tx = null; manual = true; try { dev.gatt.disconnect(); } catch (e) {}
      throw new Error("Connected, but couldn't find a way to send data to this printer.");
    }
    ack = proto === 'escpos' && !!tx.properties.write;
    info += `\nMode: ${{lx:'Funny Print LX', cat:'cat printer', escpos:'ESC/POS'}[proto]} · sending on ${short(tx.uuid)} ${ack ? '(confirmed)' : '(fast)'}`;
    remember(d);
    emit('connection', true);
    say(`Connected to ${d.name || 'printer'}`);
    return true;
  }

  // The printer dropped out (slept, went out of range…): keep trying quietly.
  function autoRetry(d, n) {
    const waits = [1000, 3000, 6000, 10000, 20000, 30000];
    if (n >= waits.length) { emit('status', `Couldn't reach ${d.name || 'the printer'}. Is it on? Tap Connect to try again.`); watchFor(d); return; }
    retryTimer = setTimeout(async () => {
      if (d !== dev || tx || manual) return;
      try { await setupOnce(d, lastPref, true); } catch (e) { if (!tx) autoRetry(d, n + 1); }
    }, waits[n]);
  }

  // Where Chrome supports it, connect as soon as the printer is switched on.
  async function watchFor(d) {
    if (!d.watchAdvertisements || watching === d) return;
    try {
      watching = d;
      const ac = new AbortController();
      d.addEventListener('advertisementreceived', async () => {
        ac.abort(); watching = null;
        if (tx || manual || d !== dev) return;
        try { await setupOnce(d, lastPref); } catch (e) { if (!tx) autoRetry(d, 0); }
      }, {once: true});
      await d.watchAdvertisements({signal: ac.signal});
    } catch (e) { watching = null; }
  }

  // On page load: reconnect to the last printer without the chooser, if Chrome lets us.
  // Returns 'connected' | 'waiting' (printer off; will connect when it appears) | 'needs-tap' | 'none'.
  async function reconnect(opts = {}) {
    const last = lastPrinter();
    if (!last) return 'none';
    if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return 'needs-tap';
    let list = [];
    try { list = await navigator.bluetooth.getDevices(); } catch (e) { return 'needs-tap'; }
    const d = list.find(x => x.id === last.id) || list.find(x => last.name && x.name === last.name);
    if (!d) return 'needs-tap';
    const pref = opts.proto || 'auto';
    for (let i = 0; i < 2; i++) {
      try { await setupOnce(d, pref); return 'connected'; } catch (e) { await sleep(1500); }
    }
    dev = d; lastPref = pref;
    emit('status', `${d.name || 'Printer'} isn't answering. It will connect when you turn it on.`);
    watchFor(d); autoRetry(d, 2);
    return 'waiting';
  }

  function withFeed(canvas, feed) {
    const c = document.createElement('canvas'); c.width = W; c.height = canvas.height + feed;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, c.height);
    x.drawImage(canvas, 0, 0);
    x.fillStyle = '#000'; x.fillRect(W / 2, c.height - 1, 1, 1);   // one dot so the blank rows can't be skipped
    return c;
  }

  async function print(canvas, o = {}) {
    if (busy) throw new Error('Already printing');
    if (!tx && !(await resume())) throw new Error('Not connected');
    o = {darkness: 4, feed: 80, flip: false, ...o};
    o.feed = Math.max(0, o.feed | 0);
    busy = true;
    try {
      // Blank paper after printing: for LX and ESC/POS printers it is printed as part of the image,
      // ending in one dot, because some printers skip trailing blank rows or ignore feed commands.
      if (proto !== 'cat' && o.feed > 0) canvas = withFeed(canvas, o.feed);
      if (proto === 'lx') await lxPrint(canvas, o);
      else if (proto === 'escpos') { fault = ''; await escposPrint(canvas, o); if (fault) throw new Error(fault); }
      else await stream(catJob(canvas, o));
    } finally { busy = false; emit('progress', 0); }
  }

  return {
    W,
    connect, print,
    reconnect, resume,
    get drops() { return drops; },
    disconnect() { manual = true; clearTimeout(retryTimer); if (dev && dev.gatt.connected) dev.gatt.disconnect(); else { tx = null; emit('connection', false); emit('status', 'Disconnected'); } },
    get lastName() { const l = lastPrinter(); return l ? l.name : ''; },
    get canAutoReconnect() { return !!(navigator.bluetooth && navigator.bluetooth.getDevices); },
    on(ev, fn) { handlers[ev].push(fn); },
    get connected() { return !!tx; },
    get busy() { return busy; },
    get name() { return dev ? dev.name : ''; },
    get mode() { return proto; },
    get info() {
      if (proto !== 'escpos') return info;
      return info + `\nFlow control: ${creditMode ? `credits (${credits} left${payloadLimit ? `, max ${payloadLimit} bytes per write` : ''})` : (creditChars.length ? 'none received yet' : 'none')}`
        + (rxLog.length ? '\nPrinter said:\n  ' + rxLog.join('\n  ') : '');
    },
    get ack() { return ack; },
    get supported() { return !!navigator.bluetooth; }
  };
})();
