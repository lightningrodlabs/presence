// Throwaway. The utility process: echoes frame sizes, or generates streams.
let outFrames = 0;
function frame(s, n, body) {
  const buf = new Uint8Array(16 + body).fill(((n * 3 + s * 30) & 0xff) | 0x40);
  const view = new DataView(buf.buffer);
  view.setUint32(0, s, true);
  view.setFloat64(8, Date.now(), true);
  return buf.buffer;
}
process.parentPort.on('message', (e) => {
  if (e.data.type === 'hidden-window') {
    // The window was minimized at 12 s. Count what arrives from 14 s to 30 s.
    setTimeout(() => {
      const before = outFrames;
      setTimeout(() => {
        process.parentPort.postMessage(`host hidden window 14 s to 30 s: out_fps=${((outFrames - before) / 16).toFixed(1)}`);
      }, 16000);
    }, 2000);
    return;
  }
  const port = e.ports[0];
  port.on('message', (event) => {
    const m = event.data;
    if (!m) return;
    if (m.type === 'frame') {
      outFrames++;
      if (process.env.ILDUMP) require('node:fs').appendFileSync(process.env.ILDUMP, Buffer.from(m.buf));
      port.postMessage({ type: 'ack', id: m.id, bytes: m.buf.byteLength });
    } else if (m.type === 'startIn') {
      const pixels = m.width * m.height;
      const body = m.i420 ? (pixels * 3) / 2 : pixels * 4;
      const start = Date.now();
      for (let s = 0; s < m.streams; s++) {
        let n = 0;
        const tick = () => {
          if (Date.now() - start > m.seconds * 1000) return;
          port.postMessage({ type: 'in', buf: frame(s, n, body) });
          n++;
          setTimeout(tick, Math.max(0, start + (n * 1000) / 30 - Date.now()));
        };
        tick();
      }
    }
  });
  port.start();
});
