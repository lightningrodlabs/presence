#!/usr/bin/env python3
"""
Measures how a WebKitGTK page's sound can be played on a chosen output.

Run on a Linux desktop session (needs a display and PulseAudio or
pipewire-pulse, python3-gi, gir1.2-webkit2-4.1, pactl, ffmpeg):

    PROBE_MODE=os-move python3 apps/standalone/scripts/audio-output-probe.py

It opens a small WebKitGTK window for about 15 s, creates two null sinks
and removes them at the end. Nothing is played on a real device. It prints
where each stream plays (pactl) and the level and the clicks recorded on
each sink's monitor.

Modes (PROBE_MODE), with the results of 2026-12-24 on WebKitGTK 2.50.4:
  os-move        No WebKit feature is changed. The app's streams carry a tag
                 (PULSE_PROP) and are moved with `pactl move-sink-input`.
                 Both the AudioContext stream and the <audio> element's
                 stream played on the chosen sink (6 of 6 clicks). This is
                 what the app does (apps/standalone/src-tauri/src/audio_output.rs).
  file-setsink   WebKit's speaker features on, an <audio> element playing a
                 file, `setSinkId`: the sound arrived on the chosen sink.
  bridge-setsink The AudioContext routed through a
                 MediaStreamAudioDestinationNode into an <audio> element with
                 `setSinkId`: silent (peak 0). Not used.
  bridge-pactl   The same bridge, its element stream moved by pactl: silent.

Known side effect: WirePlumber 0.4 saves each move as a rule keyed by the
stream's role in ~/.local/state/wireplumber/restore-stream, naming the
probe's sink. A rule for a sink that no longer exists has no effect.
PROBE_SUFFIX gives the two sinks another name.

Exit status 0 when the mode's checks hold.
"""
import array, json, os, subprocess, sys, tempfile
import gi
gi.require_version("Gtk", "3.0"); gi.require_version("WebKit2", "4.1")
from gi.repository import Gtk, WebKit2, GLib

FLAGS = {"ExposeSpeakers": True, "ExposeSpeakersWithoutMicrophone": True,
         "PerElementSpeakerSelection": True, "SpeakerSelectionRequiresUserGesture": False}
RATE, CLICKS, CLICK_GAP_S, RECORD_S = 48000, 6, 1.0, 9
MODE = os.environ.get("PROBE_MODE", "bridge-setsink")  # or bridge-pactl, file-setsink, os-move
SUFFIX = os.environ.get("PROBE_SUFFIX", "")
TAG = "probe-%d" % os.getpid()
if MODE == "os-move":
    # libpulse adds these to every stream of this process and of the web
    # process it starts. The tag finds our streams; restore-target=false
    # asks the session manager not to save the move as a rule.
    os.environ["PULSE_PROP"] = os.environ.get("PROBE_PULSE_PROP", "presence.instance=%s state.restore-target=false" % TAG)

SETUP_JS = r"""
(async () => {
  const r = {};
  try {
    r.elSink = 'setSinkId' in HTMLMediaElement.prototype;
    r.ctxSink = 'setSinkId' in AudioContext.prototype;
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); r.gum = 'ok'; }
    catch (e) { r.gum = 'ERR ' + e.name; }
    const outs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput');
    r.outputs = outs.map(d => d.label);
    const ctx = new AudioContext();
    await Promise.race([ctx.resume(), new Promise(res => setTimeout(res, 3000))]);
    r.ctxState = ctx.state; r.sampleRate = ctx.sampleRate;
    const out = ctx.createGain();
    out.connect(ctx.destination);                       // the direct path
    const dest = ctx.createMediaStreamDestination();    // the bridge
    out.connect(dest);
    const a = new Audio(); document.body.appendChild(a);
    if (MODE === 'file-setsink') {
      const n = 48000 * 4, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
      const w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
      v.setUint16(22, 1, true); v.setUint32(24, 48000, true); v.setUint32(28, 96000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      w(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i * 2 * Math.PI * 1000 / 48000) * 16000, true);
      a.src = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })); a.loop = true;
    } else {
      a.srcObject = dest.stream;
    }
    await a.play(); r.playing = !a.paused;
    const target = outs.find(d => /PresenceProbeBridge/.test(d.label));
    r.target = target ? target.label : null;
    if (target && r.elSink && MODE !== 'bridge-pactl' && MODE !== 'os-move') {
      try { await a.setSinkId(target.deviceId); r.setSink = 'ok'; r.sinkIdMatches = a.sinkId === target.deviceId; }
      catch (e) { r.setSink = 'ERR ' + e.name + ' ' + e.message; }
    }
    window.__probe = { ctx, out };
  } catch (e) { r.fatal = String(e); }
  document.title = 'SETUP ' + JSON.stringify(r);
})();
"""
CLICKS_JS = r"""
(() => {
  const { ctx, out } = window.__probe;
  const t0 = ctx.currentTime + 1.5;
  for (let i = 0; i < %d; i++) {
    const osc = ctx.createOscillator(); osc.frequency.value = 1000;
    const g = ctx.createGain(); g.gain.value = 0;
    g.gain.setValueAtTime(0.6, t0 + i * %f); g.gain.setValueAtTime(0, t0 + i * %f + 0.01);
    osc.connect(g).connect(out); osc.start(t0 + i * %f - 0.05); osc.stop(t0 + i * %f + 0.05);
  }
  document.title = 'CLICKS scheduled';
})();
""" % (CLICKS, CLICK_GAP_S, CLICK_GAP_S, CLICK_GAP_S, CLICK_GAP_S)

def pactl(*args):
    return subprocess.run(["pactl", *args], capture_output=True, text=True).stdout.strip()

def our_sink_inputs():
    sinks = {s["index"]: s["name"] for s in json.loads(pactl("-f", "json", "list", "sinks") or "[]")}
    res = []
    for si in json.loads(pactl("-f", "json", "list", "sink-inputs") or "[]"):
        p = si.get("properties", {})
        if p.get("application.process.binary") == "WebKitWebProcess" and p.get("application.name") == os.path.basename(sys.argv[0]):
            res.append({"index": si["index"], "role": p.get("media.role"), "sink": sinks.get(si.get("sink")),
                        "tag": p.get("presence.instance"), "restore": p.get("state.restore-target")})
    return res

def click_onsets(samples, threshold=2000, refractory=RATE // 2):
    onsets, i, n = [], 0, len(samples)
    while i < n:
        if abs(samples[i]) > threshold:
            onsets.append(i); i += refractory
        else:
            i += 1
    return onsets

state = {"setup": None, "inputs": None, "wav": None, "rec": None, "ok": False}
modules = [pactl("load-module", "module-null-sink", "sink_name=presence_probe_bridge"+SUFFIX, "sink_properties=device.description=PresenceProbeBridge"),
           pactl("load-module", "module-null-sink", "sink_name=presence_probe_direct"+SUFFIX, "sink_properties=device.description=PresenceProbeDirect")]

settings = WebKit2.Settings()
settings.set_enable_media_stream(True)
settings.set_media_playback_requires_user_gesture(False)
features = WebKit2.Settings.get_all_features()
found = {}
for i in range(features.get_length()):
    f = features.get(i)
    if MODE != "os-move" and f.get_identifier() in FLAGS:
        settings.set_feature_enabled(f, FLAGS[f.get_identifier()]); found[f.get_identifier()] = True
view = WebKit2.WebView(settings=settings, website_policies=WebKit2.WebsitePolicies(autoplay=WebKit2.AutoplayPolicy.ALLOW))
view.connect("permission-request", lambda v, req: (req.allow(), True)[1])

def js(code):
    view.evaluate_javascript("window.MODE = %s;\n" % json.dumps(MODE) + code, -1, None, None, None, None, None)

def on_title(v, _):
    t = v.get_title() or ""
    if t.startswith("SETUP "):
        state["setup"] = json.loads(t[6:])
        GLib.timeout_add(1500, after_setup)

def after_setup():
    # Send the AudioContext's own stream to the second null sink, so the
    # direct path can be recorded and nothing reaches a real device.
    for si in our_sink_inputs():
        if MODE == "os-move":
            pactl("move-sink-input", str(si["index"]), "presence_probe_bridge" + SUFFIX)
        elif si["role"] == "webaudio":
            pactl("move-sink-input", str(si["index"]), "presence_probe_direct" + SUFFIX)
        elif MODE == "bridge-pactl":
            pactl("move-sink-input", str(si["index"]), "presence_probe_bridge")
    state["inputs"] = our_sink_inputs()
    state["wav"] = tempfile.mktemp(suffix=".raw")
    state["rec"] = subprocess.Popen(
        ["ffmpeg", "-loglevel", "error", "-y",
         "-f", "pulse", "-i", "presence_probe_bridge"+SUFFIX+".monitor", "-f", "pulse", "-i", "presence_probe_direct"+SUFFIX+".monitor",
         "-filter_complex", "[0:a]pan=mono|c0=c0[a];[1:a]pan=mono|c0=c0[b];[a][b]amerge=inputs=2",
         "-ar", str(RATE), "-ac", "2", "-t", str(RECORD_S), "-f", "s16le", state["wav"]])
    GLib.timeout_add(700, lambda: (js(CLICKS_JS), False)[1])
    GLib.timeout_add(int((RECORD_S + 1.5) * 1000), finish)
    return False

def finish():
    state["rec"].wait(timeout=10)
    Gtk.main_quit(); return False

view.connect("notify::title", on_title)
view.connect("load-changed", lambda v, e: e == WebKit2.LoadEvent.FINISHED and js(SETUP_JS))
win = Gtk.Window(title="Presence audio output probe"); win.set_default_size(320, 120); win.add(view); win.show_all()
view.load_html("<html><body>Presence audio output probe</body></html>", "http://localhost/")
GLib.timeout_add(40000, lambda: (print("TIMEOUT"), Gtk.main_quit())[1])
try:
    Gtk.main()
finally:
    for m in modules:
        pactl("unload-module", m)

print("mode:", MODE)
print("WebKitGTK", WebKit2.get_major_version(), WebKit2.get_minor_version(), WebKit2.get_micro_version())
print("features found:", sorted(found))
print("page:", json.dumps(state["setup"]))
print("streams:", json.dumps(state["inputs"]))
s = state["setup"] or {}
checks = {
    "setSinkId on media elements": s.get("elSink") is True,
    "outputs listed": bool(s.get("outputs")),
    "setSinkId resolved": s.get("setSink") == "ok" and s.get("sinkIdMatches") is True,
    "element stream on the chosen sink": any(i["role"] == "music" and i["sink"] == "presence_probe_bridge" for i in (state["inputs"] or [])),
}
if state["wav"] and os.path.exists(state["wav"]):
    raw = array.array("h"); raw.frombytes(open(state["wav"], "rb").read()); os.unlink(state["wav"])
    bridge, direct = raw[0::2], raw[1::2]
    print("peak level (of 32767): bridge", max(map(abs, bridge), default=0), "direct", max(map(abs, direct), default=0),
          "| seconds recorded %.1f" % (len(bridge) / RATE))
    ob, od = click_onsets(bridge), click_onsets(direct)
    print("clicks heard: bridge", len(ob), "direct", len(od), "of", CLICKS)
    checks["clicks arrive on the chosen sink"] = len(ob) == CLICKS
    if len(ob) == len(od) == CLICKS:
        d = sorted((b - a) * 1000.0 / RATE for a, b in zip(od, ob))
        print("bridge later than direct, ms: min %.0f median %.0f max %.0f" % (d[0], d[len(d) // 2], d[-1]))
for name, ok in checks.items():
    print(("PASS" if ok else "FAIL"), name)
sys.exit(0 if all(checks.values()) else 1)
