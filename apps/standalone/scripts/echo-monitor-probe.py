#!/usr/bin/env python3
"""
Measures an echo canceller that the app owns: a `pipewire -c <conf>` child
that loads libpipewire-module-echo-cancel in monitor mode. In monitor mode
the canceller's reference is everything that plays on one output device,
so it needs no virtual sink and moves no stream.

    python3 apps/standalone/scripts/echo-monitor-probe.py            # silent
    PROBE_ROOM=1 PROBE_MIC=<source> PROBE_SINK=<sink> python3 ...    # plays sound

Silent mode builds a loop from null sinks: SINK is the "speaker", BUS is the
"air in front of the microphone" (a loopback carries SINK to BUS), MIC is
the microphone. Room mode uses a real output and a real microphone.

A WebKitGTK page captures from the microphone (bare, or the canceller's
source) and reports the level each half second. Scenarios:
  own      the page plays noise on the speaker
  other    another program plays on the speaker (a second seat's sound)
  near     another program plays straight onto BUS (a voice in the room)
  vanish   the canceller is killed with SIGKILL while the page captures
"""
import array, json, math, os, signal, subprocess, sys, tempfile, time

SINK, MIC = "presence_ecm_sink", "presence_ecm_mic"
BUS = os.environ.get("PROBE_BUS", "presence_ecm_bus")
MIC_LABEL, EC_LABEL, EC_SRC = "PresenceEcmMic", "PresenceEcmCancelled", "presence_ecm_src"

PAGE_JS = r"""
(async () => {
  const r = { events: [] };
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  try {
    (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop());
    const list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const mic = list.find(d => d.label.includes(P.label));
    r.inputs = list.map(d => d.label);
    if (!mic) throw new Error('microphone not listed: ' + P.label);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: { exact: mic.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const track = stream.getAudioTracks()[0];
    r.trackLabel = track.label;
    for (const e of ['ended', 'mute', 'unmute']) track.addEventListener(e, () => r.events.push([e, at()]));
    navigator.mediaDevices.addEventListener('devicechange', () => r.events.push(['devicechange', at()]));
    const ctx = new AudioContext();
    await Promise.race([ctx.resume(), new Promise(res => setTimeout(res, 1500))]);
    r.rate = ctx.sampleRate;
    const an = ctx.createAnalyser(); an.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const level = async ms => {
      let sum = 0, n = 0; const end = performance.now() + ms;
      while (performance.now() < end) {
        an.getFloatTimeDomainData(buf);
        for (const v of buf) { sum += v * v; n++; }
        await new Promise(res => setTimeout(res, 40));
      }
      return Math.round(100 * Math.log10(sum / n + 1e-12)) / 10;
    };
    r.silenceDb = await level(1500);
    if (P.play) {
      const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.5;
      const src = ctx.createBufferSource(); src.buffer = noise; src.loop = true;
      const band = ctx.createBiquadFilter(); band.type = 'bandpass'; band.frequency.value = 1200; band.Q.value = 0.6;
      const gate = ctx.createGain();
      for (let i = 0; i < 80; i++) gate.gain.setValueAtTime((i % 2 ? 0.15 : 1) * P.gain, ctx.currentTime + i * 0.5);
      src.connect(band).connect(gate).connect(ctx.destination); src.start();
    }
    document.title = 'STARTED';
    r.levels = [];
    for (let i = 0; i < P.seconds * 2; i++) r.levels.push(await level(500));
    r.readyState = track.readyState; r.muted = track.muted;
    const after = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    r.stillListed = after.some(d => d.label.includes(P.label));
  } catch (e) { r.error = String(e); }
  document.title = 'RESULT ' + JSON.stringify(r);
})();
"""

def sh(*args):
    return subprocess.run(args, capture_output=True, text=True).stdout.strip()

def child():
    import gi
    gi.require_version("Gtk", "3.0"); gi.require_version("WebKit2", "4.1")
    from gi.repository import Gtk, WebKit2, GLib
    settings = WebKit2.Settings()
    settings.set_enable_media_stream(True)
    settings.set_media_playback_requires_user_gesture(False)
    view = WebKit2.WebView(settings=settings,
                           website_policies=WebKit2.WebsitePolicies(autoplay=WebKit2.AutoplayPolicy.ALLOW))
    view.connect("permission-request", lambda v, req: (req.allow(), True)[1])
    def on_title(v, _):
        t = v.get_title() or ""
        if t == "STARTED": print("STARTED", flush=True)
        if t.startswith("RESULT "):
            print(t[7:], flush=True); Gtk.main_quit()
    view.connect("notify::title", on_title)
    code = "const P = %s;\n%s" % (os.environ["PROBE_PAGE"], PAGE_JS)
    view.connect("load-changed", lambda v, e: e == WebKit2.LoadEvent.FINISHED and
                 view.evaluate_javascript(code, -1, None, None, None, None, None))
    win = Gtk.Window(title="Presence echo probe"); win.set_default_size(320, 120); win.add(view); win.show_all()
    view.load_html("<html><body>Presence echo canceller probe</body></html>", "http://localhost/")
    GLib.timeout_add(60000, lambda: (print(json.dumps({"error": "timeout"}), flush=True), Gtk.main_quit())[1])
    Gtk.main()

if len(sys.argv) > 1 and sys.argv[1] == "child":
    child(); sys.exit(0)

ROOM = bool(os.environ.get("PROBE_ROOM"))
mic = os.environ.get("PROBE_MIC", MIC)
sink = os.environ.get("PROBE_SINK", SINK)
mic_label = os.environ.get("PROBE_MIC_LABEL", MIC_LABEL)
gain = float(os.environ.get("PROBE_GAIN", "1"))
scenarios = os.environ.get("PROBE_SCENARIOS", "own" if ROOM else "own,other,near,vanish").split(",")

modules = []
def load(*args):
    m = sh("pactl", "load-module", *args)
    if m.isdigit(): modules.append(m)
    return m

CONF = """
context.properties = { log.level = 2 }
context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.*       = support/libspa-support
}
context.modules = [
    { name = libpipewire-module-rt flags = [ ifexists nofail ] }
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-echo-cancel
        args = {
            monitor.mode = true
            library.name = aec/libspa-aec-webrtc
            capture.props = { node.name = presence_ecm_capture target.object = "%s" }
            sink.props = { node.name = presence_ecm_ref target.object = "%s" }
            source.props = { node.name = %s node.description = "%s" }
        }
    }
]
""" % (mic, sink, EC_SRC, EC_LABEL)

def chirps():
    rate, pcm, phase = 48000, array.array("h"), 0.0
    for n in range(rate * 60):
        t = n / rate
        phase += 2 * math.pi * (300 + 2700 * ((t * 1.7) % 1.0)) / rate
        pcm.append(int(3276 * math.sin(phase)) if (t % 0.7) < 0.4 else 0)
    f = tempfile.NamedTemporaryFile(suffix=".raw", delete=False); f.write(pcm.tobytes()); f.close()
    return f.name

def player(target, path):
    return subprocess.Popen(["pacat", "--playback", "--raw", "--volume=65536", "--channels=1", "--rate=48000",
                             "-d", target, path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def canceller():
    conf = tempfile.NamedTemporaryFile("w", suffix=".conf", delete=False); conf.write(CONF); conf.close()
    log = open(os.path.join(tempfile.gettempdir(), "ecm-pipewire.log"), "w")
    p = subprocess.Popen(["pipewire", "-c", conf.name], stdout=log, stderr=log)
    for _ in range(40):
        time.sleep(0.1)
        if EC_SRC in sh("pactl", "list", "short", "sources"): break
    return p

def cpu_ticks(pid):
    f = open("/proc/%d/stat" % pid).read().rsplit(")", 1)[1].split()
    return int(f[11]) + int(f[12])

def run_page(label, play, seconds, on_started=None):
    env = dict(os.environ, PULSE_SINK=sink,
               PROBE_PAGE=json.dumps({"label": label, "play": play, "seconds": seconds, "gain": gain}))
    p = subprocess.Popen([sys.executable, __file__, "child"], stdout=subprocess.PIPE, text=True, env=env)
    result = {"error": "no result"}
    for line in p.stdout:
        line = line.strip()
        if line == "STARTED" and on_started: on_started()
        if line.startswith("{"): result = json.loads(line)
    p.wait()
    return result

def steady(r):
    lv = r.get("levels") or []
    lv = lv[8:]                       # after 4 s: a canceller has adapted
    return round(10 * math.log10(sum(10 ** (v / 10) for v in lv) / len(lv)), 1) if lv else None

print("WebKitGTK:", sh("pkg-config", "--modversion", "webkit2gtk-4.1"), "| PipeWire:", sh("pipewire", "--version").split()[-1])
if not ROOM:
    load("module-null-sink", "sink_name=" + SINK)
    load("module-null-sink", "sink_name=" + BUS)
    load("module-loopback", "source=%s.monitor" % SINK, "sink=" + BUS, "latency_msec=30", "sink_dont_move=true", "source_dont_move=true")
    load("module-remap-source", "master=%s.monitor" % BUS, "source_name=" + MIC, "source_properties=device.description=" + MIC_LABEL)
tone = chirps()
out = {}
try:
    for sc in scenarios:
        for with_ec in (False, True):
            if sc == "vanish" and not with_ec: continue
            ec = canceller() if with_ec else None
            if ec and sc == scenarios[0]:
                print("canceller links:\n" + "\n".join(l for l in sh("pw-link", "-l").splitlines() if "presence_ecm" in l))
            extra = player(sink, tone) if sc == "other" else player(BUS, tone) if sc == "near" else None
            marks = {}
            def started():
                if not ec: return
                marks["ticks"], marks["t"] = cpu_ticks(ec.pid), time.time()
                if sc == "vanish":
                    time.sleep(4); os.kill(ec.pid, signal.SIGKILL); time.sleep(1.5)
                    marks["sourceAfterKill"] = EC_SRC in sh("pactl", "list", "short", "sources")
                    marks["nodesAfterKill"] = [l for l in sh("pw-cli", "ls", "Node").splitlines() if "presence_ecm_" in l and "sink" not in l and "bus" not in l and "mic" not in l]
            r = run_page(EC_LABEL if with_ec else mic_label, sc in ("own", "vanish"), 10, started)
            if ec and ec.poll() is None:
                dt = time.time() - marks.get("t", time.time())
                if dt > 1: marks["cpuPercent"] = round(100 * (cpu_ticks(ec.pid) - marks["ticks"]) / os.sysconf("SC_CLK_TCK") / dt, 1)
                ec.terminate(); ec.wait()
            if extra: extra.kill()
            key = sc + ("+canceller" if with_ec else "")
            out[key] = dict(steadyDb=steady(r), silenceDb=r.get("silenceDb"), first3s=(r.get("levels") or [])[:6],
                            events=r.get("events"), readyState=r.get("readyState"), muted=r.get("muted"),
                            stillListed=r.get("stillListed"), error=r.get("error"), **marks)
            if sc == "vanish": out[key]["levels"] = r.get("levels")
            print(key, json.dumps(out[key]))
            time.sleep(0.5)
finally:
    for m in reversed(modules): sh("pactl", "unload-module", m)
    os.unlink(tone)

for sc in ("own", "other", "near"):
    a, b = out.get(sc, {}).get("steadyDb"), out.get(sc + "+canceller", {}).get("steadyDb")
    if a is not None and b is not None:
        print("%-6s bare %.1f dB, with canceller %.1f dB, cut %.1f dB" % (sc, a, b, a - b))
