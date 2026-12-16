// @ts-nocheck
/**
 * `?mode=probe`: why does a hidden sampler `<video>` not play in WebKitGTK?
 *
 * Presence's live path (2026-12-16 two-seat runs) samples the camera from an
 * unseen one-pixel `<video>` (`FilmstripSampler`). Its `play()` often stayed
 * pending past the 5 s limit, at readyState 0, for up to 142 s of retries,
 * and the sender's self-view looked squashed afterwards.
 *
 * The probe mirrors Presence: one camera track shown in a visible self-view,
 * then a hidden element on the same track. Per trial it records how long
 * `play()` takes (or that it timed out), the hidden element's readyState, and
 * the self-view's video size before and after. Variants are run round-robin,
 * half with a freshly opened camera and half with one already running.
 */

const TIMEOUT_MS = 5000;

const VARIANTS = {
  // The current FilmstripSampler element.
  'px1-op0': { width: '1px', height: '1px', opacity: '0' },
  'px1-op1': { width: '1px', height: '1px', opacity: '1' },
  'px16-op001': { width: '16px', height: '16px', opacity: '0.01' },
  'px160-op1': { width: '160px', height: '120px', opacity: '1' },
  // Two current elements at once (the filmstrip and the live sampler).
  pair: { width: '1px', height: '1px', opacity: '0', count: 2 },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

function playWithin(v, ms) {
  const t0 = performance.now();
  return new Promise(resolve => {
    let done = false;
    const finish = outcome => {
      if (done) return;
      done = true;
      resolve({ outcome, ms: Math.round(performance.now() - t0), ready: v.readyState });
    };
    setTimeout(() => finish('timeout'), ms);
    try {
      Promise.resolve(v.play()).then(() => finish('playing'), () => finish('refused'));
    } catch {
      finish('refused');
    }
  });
}

function hiddenElement(style, track) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  Object.assign(v.style, {
    position: 'fixed',
    right: '0',
    bottom: '0',
    width: style.width,
    height: style.height,
    opacity: style.opacity,
    pointerEvents: 'none',
  });
  document.body.appendChild(v);
  v.srcObject = new MediaStream([track]);
  return v;
}

function release(v) {
  try { v.pause(); } catch {}
  v.srcObject = null;
  v.remove();
}

function size(v) {
  return `${v.videoWidth}x${v.videoHeight}`;
}

export async function runProbe(report) {
  const rounds = Number(new URLSearchParams(globalThis.__TESTBED_QUERY ?? location.search).get('rounds') ?? 6);
  document.body.innerHTML = '<p id="probe-status">probe</p>';
  const status = document.getElementById('probe-status');
  const self = document.createElement('video');
  self.muted = true;
  self.playsInline = true;
  Object.assign(self.style, { width: '320px', height: '240px', objectFit: 'contain', background: '#222' });
  document.body.appendChild(self);

  let track = null;
  const openCamera = async () => {
    const t0 = performance.now();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    track = stream.getVideoTracks()[0];
    self.srcObject = new MediaStream([track]);
    const selfPlay = await playWithin(self, TIMEOUT_MS);
    const s = track.getSettings();
    return { openMs: Math.round(performance.now() - t0), selfPlay, settings: `${s.width}x${s.height}@${s.frameRate}` };
  };
  const closeCamera = () => {
    track?.stop();
    track = null;
    self.srcObject = null;
  };

  try {
    const first = await openCamera();
    report('probe.camera', true, JSON.stringify(first));
  } catch (e) {
    report('SUMMARY', false, `camera failed: ${e?.name}: ${e?.message}`);
    return;
  }

  const cond = new URLSearchParams(globalThis.__TESTBED_QUERY ?? location.search).get('cond');
  if (cond) {
    await runConditions(report, rounds, self, closeCamera, () => track, t => { track = t; });
    return;
  }
  const results = {};
  for (const name of Object.keys(VARIANTS)) results[name] = [];

  for (let round = 0; round < rounds; round++) {
    for (const [name, style] of Object.entries(VARIANTS)) {
      const fresh = round % 2 === 0;
      let cam = null;
      if (fresh) {
        closeCamera();
        await sleep(300);
        cam = await openCamera();
      } else {
        await sleep(1000);
      }
      status.textContent = `round ${round + 1}/${rounds} ${name} ${fresh ? 'fresh' : 'running'}`;
      const selfBefore = size(self);
      const els = Array.from({ length: style.count ?? 1 }, () => hiddenElement(style, track));
      const plays = await Promise.all(els.map(v => playWithin(v, TIMEOUT_MS)));
      await sleep(500);
      const trial = {
        round,
        fresh,
        selfPlay: cam?.selfPlay,
        plays,
        hidden: els.map(size),
        selfBefore,
        selfAfter: size(self),
        settings: cam?.settings,
      };
      els.forEach(release);
      await sleep(300);
      trial.selfAfterRelease = size(self);
      results[name].push(trial);
      const ok = plays.every(p => p.outcome === 'playing');
      report(`trial ${name}`, ok, JSON.stringify(trial));
    }
  }

  const summary = Object.entries(results).map(([name, trials]) => {
    const all = trials.flatMap(t => t.plays.map(p => ({ ...p, fresh: t.fresh })));
    const okFresh = all.filter(p => p.fresh && p.outcome === 'playing').length;
    const okRun = all.filter(p => !p.fresh && p.outcome === 'playing').length;
    const nFresh = all.filter(p => p.fresh).length;
    const nRun = all.length - nFresh;
    return `${name}: fresh ${okFresh}/${nFresh} running ${okRun}/${nRun}`;
  });
  closeCamera();
  report('SUMMARY', true, summary.join(' | '));
}

/** Presence-like conditions, current element style only, fresh camera each trial. */
async function runConditions(report, rounds, self, closeCamera, getTrack, setTrack) {
  const style = VARIANTS['px1-op0'];
  const busy = { on: false };
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  // Like the live path: 15 times a second, draw and read 640x360 pixels.
  setInterval(() => {
    if (!busy.on) return;
    const t0 = performance.now();
    ctx.fillStyle = `rgb(${Math.random() * 255},0,0)`;
    ctx.fillRect(0, 0, 640, 360);
    const d = ctx.getImageData(0, 0, 640, 360).data;
    let x = 0;
    for (let i = 0; i < d.length; i += 4) x += d[i];
    while (performance.now() - t0 < 25) x++;
    globalThis.__sink = x;
  }, 66);
  const counts = {};
  const condList = new URLSearchParams(globalThis.__TESTBED_QUERY ?? location.search).get('cond');
  const conditions = condList && condList !== '1' ? condList.split(',') : ['nowait', 'noself', 'load'];
  if (conditions.some(c => c.startsWith('mutate'))) {
    await runMutate(report, rounds, self, conditions);
    return;
  }
  for (let round = 0; round < rounds; round++) {
    for (const c of conditions) {
      closeCamera();
      await new Promise(r => setTimeout(r, 300));
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      const track = stream.getVideoTracks()[0];
      setTrack(track);
      busy.on = c === 'load';
      let selfPlay = null;
      if (c !== 'noself') {
        self.srcObject = new MediaStream([track]);
        selfPlay = playWithin(self, TIMEOUT_MS);
      }
      const v = hiddenElement(style, track);
      const play = await playWithin(v, TIMEOUT_MS);
      const trial = { round, cond: c, play, self: selfPlay ? await selfPlay : null, selfSize: size(self) };
      release(v);
      busy.on = false;
      counts[c] = counts[c] ?? [0, 0];
      counts[c][1]++;
      if (play.outcome === 'playing') counts[c][0]++;
      report(`cond ${c}`, play.outcome === 'playing', JSON.stringify(trial));
    }
  }
  closeCamera();
  report('SUMMARY', true, Object.entries(counts).map(([c, [ok, n]]) => `${c}: ${ok}/${n}`).join(' | '));
}

/**
 * Presence's self-view: ONE MediaStream (mainStream, with the microphone's
 * audio track) is bound to the self-view and stays bound; videoOn adds the
 * camera track to it, videoOff removes it (streams-store.ts). `mutate`: the
 * camera track is added to the already-playing stream, then the hidden
 * element starts. `mutate-swap`: as `mutate`, then the camera is closed and
 * reopened and the stream's video track swapped, as a camera off/on does.
 */
async function runMutate(report, rounds, self, conditions) {
  const style = VARIANTS['px1-op0'];
  const ac = new AudioContext();
  const osc = ac.createOscillator();
  const dest = ac.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  const audioTrack = dest.stream.getAudioTracks()[0];
  const counts = {};
  const openCam = async () =>
    (await navigator.mediaDevices.getUserMedia({ video: { frameRate: { ideal: 30, min: 15 } }, audio: false })).getVideoTracks()[0];
  for (let round = 0; round < rounds; round++) {
    for (const c of conditions) {
      const main = new MediaStream([audioTrack]);
      self.srcObject = main;
      await playWithin(self, 2000);
      let cam = await openCam();
      main.addTrack(cam);
      self.play().catch(() => {});
      const steps = [];
      const trialOnce = async label => {
        const v = hiddenElement(style, cam);
        const play = await playWithin(v, TIMEOUT_MS);
        await new Promise(r => setTimeout(r, 300));
        steps.push({ label, play, hidden: size(v), self: size(self), selfReady: self.readyState, cam: `${cam.getSettings().width}x${cam.getSettings().height}` });
        release(v);
        return play.outcome === 'playing';
      };
      let ok = await trialOnce('added');
      if (c === 'mutate-swap') {
        for (let k = 0; k < 2; k++) {
          main.removeTrack(cam);
          cam.stop();
          await new Promise(r => setTimeout(r, 800));
          cam = await openCam();
          main.addTrack(cam);
          self.play().catch(() => {});
          ok = (await trialOnce(`swap${k + 1}`)) && ok;
        }
      }
      main.getVideoTracks().forEach(t => { main.removeTrack(t); t.stop(); });
      self.srcObject = null;
      counts[c] = counts[c] ?? [0, 0];
      counts[c][1]++;
      if (ok) counts[c][0]++;
      report(`mutate ${c}`, ok, JSON.stringify({ round, steps }));
      await new Promise(r => setTimeout(r, 300));
    }
  }
  report('SUMMARY', true, Object.entries(counts).map(([c, [ok, n]]) => `${c}: ${ok}/${n}`).join(' | '));
}
