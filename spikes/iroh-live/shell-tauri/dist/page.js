// Throwaway. The page half of the frame transport spike, shared by both shells.
// Test names: out-<rgba|i420>[-hidden], in-<rgba|i420>-<streams>-<w>x<h>[-hidden].
const W = 1280, H = 720, FPS = 30, WARMUP_MS = 5000;

function pct(values, q) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * q)];
}
const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : 'nan');

function rgbaToI420(rgba, w, h) {
  const out = new Uint8Array(w * h * 3 / 2);
  let yi = 0;
  for (let i = 0; i < w * h * 4; i += 4) {
    out[yi++] = ((66 * rgba[i] + 129 * rgba[i + 1] + 25 * rgba[i + 2] + 128) >> 8) + 16;
  }
  let ui = w * h, vi = ui + (w * h) / 4;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      out[ui++] = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
      out[vi++] = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
    }
  }
  return out;
}

function i420ToRgba(yuv, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  const uOff = w * h, vOff = uOff + (w * h) / 4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = (y >> 1) * (w >> 1) + (x >> 1);
      const Y = 298 * (yuv[y * w + x] - 16);
      const U = yuv[uOff + c] - 128, V = yuv[vOff + c] - 128;
      const o = (y * w + x) * 4;
      out[o] = (Y + 409 * V + 128) >> 8;
      out[o + 1] = (Y - 100 * U - 208 * V + 128) >> 8;
      out[o + 2] = (Y + 516 * U + 128) >> 8;
      out[o + 3] = 255;
    }
  }
  return out;
}

async function outTest(T, format, hidden) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  canvas.style.width = '640px';
  document.getElementById('stage').append(canvas);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const runMs = hidden ? 40000 : 30000;
  const start = performance.now();
  const read = [], convert = [], send = [], total = [];
  let n = 0, sent = 0;
  await T.ready();
  while (performance.now() - start < runMs) {
    ctx.fillStyle = `hsl(${(n * 4) % 360} 70% 50%)`;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    ctx.fillRect((n * 16) % W, 0, 120, H);
    ctx.fillStyle = '#000';
    ctx.font = '120px sans-serif';
    ctx.fillText(String(n), 80, 400);
    const t0 = performance.now();
    const image = ctx.getImageData(0, 0, W, H);
    const t1 = performance.now();
    const payload = format === 'i420'
      ? rgbaToI420(image.data, W, H)
      : new Uint8Array(image.data.buffer);
    const t2 = performance.now();
    await T.sendFrame(payload);
    const t3 = performance.now();
    sent++;
    if (t0 - start > WARMUP_MS) {
      read.push(t1 - t0); convert.push(t2 - t1); send.push(t3 - t2); total.push(t3 - t0);
    }
    n++;
    const due = start + n * (1000 / FPS);
    const wait = due - performance.now();
    await new Promise((r) => setTimeout(r, Math.max(0, wait)));
  }
  const fps = sent / ((performance.now() - start) / 1000);
  await T.report(
    `out format=${format} fps=${f1(fps)} readP50=${f1(pct(read, 0.5))} convertP50=${f1(pct(convert, 0.5))} ` +
    `sendP50=${f1(pct(send, 0.5))} sendP99=${f1(pct(send, 0.99))} totalP50=${f1(pct(total, 0.5))} totalP99=${f1(pct(total, 0.99))} (ms)`);
}

async function inTest(T, format, streams, w, h, hidden) {
  const contexts = [];
  for (let s = 0; s < streams; s++) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.style.width = '300px';
    document.getElementById('stage').append(canvas);
    contexts.push(canvas.getContext('2d'));
  }
  const runMs = hidden ? 40000 : 30000;
  const startWall = Date.now();
  const delay = [], paint = [];
  const arrivals = [];
  await T.ready();
  await T.startIn({ streams, width: w, height: h, i420: format === 'i420', seconds: runMs / 1000 }, (buffer) => {
    const now = Date.now();
    const view = new DataView(buffer);
    const s = view.getUint32(0, true);
    const sentAt = view.getFloat64(8, true);
    const t0 = performance.now();
    const body = new Uint8ClampedArray(buffer, 16);
    const rgba = format === 'i420' ? i420ToRgba(body, w, h) : body;
    contexts[s].putImageData(new ImageData(rgba, w, h), 0, 0);
    arrivals.push(now - startWall);
    if (now - startWall > WARMUP_MS) {
      delay.push(now - sentAt);
      paint.push(performance.now() - t0);
    }
  });
  await new Promise((r) => setTimeout(r, runMs + 1500));
  const inWindow = (a, b) => arrivals.filter((t) => t >= a && t < b).length / ((b - a) / 1000) / streams;
  const fps = inWindow(WARMUP_MS, hidden ? 11000 : runMs);
  const hiddenFps = hidden ? ` hiddenFps=${f1(inWindow(14000, 30000))}` : '';
  await T.report(
    `in format=${format} streams=${streams} size=${w}x${h} fpsPerStream=${f1(fps)}${hiddenFps} ` +
    `delayP50=${f1(pct(delay, 0.5))} delayP99=${f1(pct(delay, 0.99))} paintP50=${f1(pct(paint, 0.5))} paintP99=${f1(pct(paint, 0.99))} (ms)`);
}

// Encoded frames across the boundary: the page runs the codec (WebCodecs) and
// only H.264 access units cross. Test names: enc-out, enc-in-<streams>-<w>x<h>.
const bitrateFor = (w, h) => Math.max(300000, Math.round(w * h * FPS * 0.055));
function avcConfig(w, h) {
  return { codec: 'avc1.42E01F', width: w, height: h, bitrate: bitrateFor(w, h), framerate: FPS,
    latencyMode: 'realtime', avc: { format: 'annexb' } };
}
function drawPattern(ctx, w, h, n) {
  ctx.fillStyle = `hsl(${(n * 4) % 360} 70% 50%)`;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff';
  ctx.fillRect((n * 16) % w, 0, w / 10, h);
  ctx.fillStyle = '#000';
  ctx.font = `${h / 6}px sans-serif`;
  ctx.fillText(String(n), w / 16, h / 2);
}

async function encOutTest(T) {
  if (!('VideoEncoder' in window)) { await T.report('enc out: this engine has no VideoEncoder'); return; }
  const config = avcConfig(W, H);
  const support = await VideoEncoder.isConfigSupported(config);
  if (!support.supported) { await T.report('enc out: H.264 encode config not supported'); return; }
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; canvas.style.width = '640px';
  document.getElementById('stage').append(canvas);
  const ctx = canvas.getContext('2d');
  const started = new Map();
  const encode = [], send = [];
  let bytes = 0, chunks = 0, failed = null;
  const start = performance.now();
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      const t = performance.now();
      const t0 = started.get(chunk.timestamp);
      started.delete(chunk.timestamp);
      const counted = t0 - start > WARMUP_MS;
      if (counted) { encode.push(t - t0); bytes += buf.byteLength; chunks++; }
      T.sendFrame(buf).then(() => { if (counted) send.push(performance.now() - t); });
    },
    error: (e) => { failed = e; },
  });
  encoder.configure(config);
  await T.ready();
  let n = 0;
  while (performance.now() - start < 30000 && !failed) {
    drawPattern(ctx, W, H, n);
    const t0 = performance.now();
    const frame = new VideoFrame(canvas, { timestamp: n * 33333 });
    started.set(frame.timestamp, t0);
    encoder.encode(frame, { keyFrame: n % 60 === 0 });
    frame.close();
    n++;
    await new Promise((r) => setTimeout(r, Math.max(0, start + n * (1000 / FPS) - performance.now())));
  }
  await encoder.flush().catch((e) => { failed = failed || e; });
  if (failed) { await T.report(`enc out failed: ${failed}`); return; }
  const secs = (30000 - WARMUP_MS) / 1000;
  await T.report(
    `enc out fps=${f1(chunks / secs)} kbps=${f1(bytes * 8 / secs / 1000)} encodeP50=${f1(pct(encode, 0.5))} encodeP99=${f1(pct(encode, 0.99))} ` +
    `sendP50=${f1(pct(send, 0.5))} sendP99=${f1(pct(send, 0.99))} (ms)`);
}

async function encInTest(T, streams, w, h) {
  if (!('VideoDecoder' in window) || !('VideoEncoder' in window)) { await T.report('enc in: this engine has no WebCodecs video'); return; }
  // One GOP of the test pattern, replayed to every decoder.
  const gop = [];
  let failed = null;
  const source = document.createElement('canvas');
  source.width = w; source.height = h;
  const sctx = source.getContext('2d');
  document.getElementById('stage').append(source);
  const encoder = new VideoEncoder({
    output: (chunk) => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); gop.push({ key: chunk.type === 'key', data: b }); },
    error: (e) => { failed = e; },
  });
  encoder.configure(avcConfig(w, h));
  for (let n = 0; n < 60; n++) {
    drawPattern(sctx, w, h, n);
    const frame = new VideoFrame(source, { timestamp: n * 33333 });
    encoder.encode(frame, { keyFrame: n === 0 });
    frame.close();
    await new Promise((r) => setTimeout(r, 33));
  }
  // No flush: on WebKitGTK 2.54 a flush here never settles. Wait for the output.
  for (let i = 0; i < 100 && gop.length < 60; i++) await new Promise((r) => setTimeout(r, 50));
  if (failed || gop.length !== 60) { await T.report(`enc in failed to make the GOP: ${failed} (${gop.length} chunks)`); return; }

  const fedAt = new Map();
  const decode = [];
  let painted = 0, messages = 0;
  const start = performance.now();
  const decoders = [];
  for (let s = 0; s < streams; s++) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h; canvas.style.width = '300px';
    document.getElementById('stage').append(canvas);
    const ctx = canvas.getContext('2d');
    const decoder = new VideoDecoder({
      output: (frame) => {
        ctx.drawImage(frame, 0, 0);
        const key = s * 1e12 + frame.timestamp;
        const t0 = fedAt.get(key);
        fedAt.delete(key);
        frame.close();
        if (t0 - start > WARMUP_MS) { decode.push(performance.now() - t0); painted++; }
      },
      error: (e) => { failed = e; },
    });
    decoder.configure({ codec: 'avc1.42E01F', optimizeForLatency: true });
    decoders.push(decoder);
  }
  await T.ready();
  // The boundary traffic of N encoded streams: 6 kB messages at 30 per second each.
  await T.startIn({ streams, width: 64, height: 64, i420: true, seconds: 30 }, () => { messages++; });
  let n = 0;
  while (performance.now() - start < 30000 && !failed) {
    const c = gop[n % 60];
    for (let s = 0; s < streams; s++) {
      const timestamp = n * 33333;
      fedAt.set(s * 1e12 + timestamp, performance.now());
      decoders[s].decode(new EncodedVideoChunk({ type: c.key ? 'key' : 'delta', timestamp, data: c.data }));
    }
    n++;
    await new Promise((r) => setTimeout(r, Math.max(0, start + n * (1000 / FPS) - performance.now())));
  }
  if (failed) { await T.report(`enc in failed: ${failed}`); return; }
  const secs = (30000 - WARMUP_MS) / 1000;
  const gopBytes = gop.reduce((a, c) => a + c.data.byteLength, 0);
  await T.report(
    `enc in streams=${streams} size=${w}x${h} fpsPerStream=${f1(painted / secs / streams)} kbpsPerStream=${f1(gopBytes * 8 / 2 / 1000)} ` +
    `decodePaintP50=${f1(pct(decode, 0.5))} decodePaintP99=${f1(pct(decode, 0.99))} boundaryMessages=${messages} (ms)`);
}

async function runSpike(T) {
  const name = await T.testName();
  const parts = name.split('-');
  const hidden = parts[parts.length - 1] === 'hidden';
  try {
    if (parts[0] === 'enc' && parts[1] === 'out') {
      await encOutTest(T);
    } else if (parts[0] === 'enc') {
      const [w, h] = parts[3].split('x').map(Number);
      await encInTest(T, Number(parts[2]), w, h);
    } else if (parts[0] === 'out') {
      await outTest(T, parts[1], hidden);
    } else {
      const [w, h] = parts[3].split('x').map(Number);
      await inTest(T, parts[1], Number(parts[2]), w, h, hidden);
    }
  } catch (e) {
    await T.report(`failed: ${e && e.stack || e}`);
  }
  await T.quit();
}
