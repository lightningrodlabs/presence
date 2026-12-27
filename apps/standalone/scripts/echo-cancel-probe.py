#!/usr/bin/env python3
"""
Measures whether WebKitGTK cancels echo when a page asks for it.

Run on a Linux desktop session (needs a display and PulseAudio or
pipewire-pulse, python3-gi, gir1.2-webkit2-4.1, pactl):

    python3 apps/standalone/scripts/echo-cancel-probe.py

A WebKitGTK page plays noise bursts into a null sink. A virtual microphone
made from that sink's monitor feeds the page's `getUserMedia` track, so the
track hears exactly what the page plays: a perfect echo. The page measures
the track's level while it plays. The run is done twice, with
`echoCancellation` true and false. If the engine cancels echo, the level
with it on is far below the level with it off.

Nothing is played on a real device. The sink and the microphone are removed
at the end.
"""
import json, os, subprocess, sys

SINK, MIC, MIC_LABEL = "presence_ec_probe", "presence_ec_probe_mic", "PresenceEcProbeMic"

PAGE_JS = r"""
(async () => {
  const r = { ec: EC };
  try {
    // A first grant, so that the device list has labels.
    (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop());
    const mic = (await navigator.mediaDevices.enumerateDevices())
      .find(d => d.kind === 'audioinput' && d.label.includes(LABEL));
    r.micFound = !!mic;
    r.inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput').map(d => d.label);
    if (!mic) throw new Error('probe microphone not listed');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: { exact: mic.deviceId }, echoCancellation: EC, noiseSuppression: false, autoGainControl: false } });
    const track = stream.getAudioTracks()[0];
    r.settings = track.getSettings();
    r.supported = navigator.mediaDevices.getSupportedConstraints().echoCancellation === true;
    const ctx = new AudioContext();
    await Promise.race([ctx.resume(), new Promise(res => setTimeout(res, 1500))]);
    r.ctxState = ctx.state; r.rate = ctx.sampleRate;
    // Capture side: an analyser on the track, connected to nothing audible.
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
      return 10 * Math.log10(sum / n + 1e-12);
    };
    r.silenceDb = await level(1500);
    // Playback side: speech-band noise in half-second bursts, like talk.
    const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.5;
    const src = ctx.createBufferSource(); src.buffer = noise; src.loop = true;
    const band = ctx.createBiquadFilter(); band.type = 'bandpass'; band.frequency.value = 1200; band.Q.value = 0.6;
    const gate = ctx.createGain();
    for (let i = 0; i < 40; i++) gate.gain.setValueAtTime(i % 2 ? 0.15 : 1, ctx.currentTime + i * 0.5);
    src.connect(band).connect(gate).connect(ctx.destination); src.start();
    r.firstSecondsDb = await level(3000);   // while a canceller would still adapt
    r.steadyDb = await level(6000);
  } catch (e) { r.error = String(e); }
  document.title = 'RESULT ' + JSON.stringify(r);
})();
"""

def pactl(*args):
    return subprocess.run(["pactl", *args], capture_output=True, text=True).stdout.strip()

def child(ec):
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
        if t.startswith("RESULT "):
            print(t[7:], flush=True); Gtk.main_quit()
    view.connect("notify::title", on_title)
    code = "const EC = %s; const LABEL = %s;\n%s" % (json.dumps(ec), json.dumps(os.environ.get("PROBE_LABEL", MIC_LABEL)), PAGE_JS)
    view.connect("load-changed", lambda v, e: e == WebKit2.LoadEvent.FINISHED and
                 view.evaluate_javascript(code, -1, None, None, None, None, None))
    win = Gtk.Window(title="Presence echo probe"); win.set_default_size(320, 120); win.add(view); win.show_all()
    view.load_html("<html><body>Presence echo cancellation probe</body></html>", "http://localhost/")
    GLib.timeout_add(40000, lambda: (print(json.dumps({"ec": ec, "error": "timeout"}), flush=True), Gtk.main_quit())[1])
    Gtk.main()

if len(sys.argv) > 1:
    child(sys.argv[1] == "on"); sys.exit(0)

print("WebKitGTK:", subprocess.run(["pkg-config", "--modversion", "webkit2gtk-4.1"], capture_output=True, text=True).stdout.strip())
m1 = pactl("load-module", "module-null-sink", "sink_name=" + SINK)
m2 = pactl("load-module", "module-remap-source", "master=%s.monitor" % SINK, "source_name=" + MIC,
           "source_properties=device.description=" + MIC_LABEL)
# The sound server's own canceller (PROBE_SYSTEM_EC=1): a sink and a source
# pair. What plays on the pair's sink is removed from the pair's source.
m3 = ""
play_sink, label = SINK, MIC_LABEL
if os.environ.get("PROBE_SYSTEM_EC"):
    m3 = pactl("load-module", "module-echo-cancel", "aec_method=webrtc",
               "source_master=" + MIC, "sink_master=" + SINK,
               "source_name=presence_ec_probe_src", "sink_name=presence_ec_probe_out",
               "source_properties=device.description=PresenceEcProbeCancelled")
    print("module-echo-cancel:", m3 or "failed to load")
    play_sink, label = "presence_ec_probe_out", "PresenceEcProbeCancelled"
    import time; time.sleep(1)
# Control (PROBE_NEAR_END=1): another program plays noise straight into the
# loop sink, as a voice in the room would reach the microphone. A canceller
# must let it through.
near = None
if os.environ.get("PROBE_NEAR_END"):
    # Chirps in bursts, at about -20 dB: not steady, so noise suppression
    # does not take them for background noise.
    import array, math, tempfile
    rate, pcm, phase = 44100, array.array("h"), 0.0
    for n in range(rate * 60):
        t = n / rate
        f = 300 + 2700 * ((t * 1.7) % 1.0)
        phase += 2 * math.pi * f / rate
        on = (t % 0.7) < 0.4
        pcm.append(int(3276 * math.sin(phase)) if on else 0)
    near_file = tempfile.NamedTemporaryFile(suffix=".raw", delete=False); near_file.write(pcm.tobytes()); near_file.close()
    near = subprocess.Popen(["pacat", "--playback", "--raw", "--volume=65536", "--channels=1", "--rate=44100", "-d", SINK, near_file.name],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
results = {}
try:
    for mode in ("off", "on"):
        # Every playback stream of the child goes to the probe sink.
        env = dict(os.environ, PULSE_SINK=play_sink, PROBE_LABEL=label)
        out = subprocess.run([sys.executable, __file__, mode], capture_output=True, text=True, env=env).stdout
        line = [l for l in out.splitlines() if l.startswith("{")]
        results[mode] = json.loads(line[-1]) if line else {"error": "no result", "raw": out[-300:]}
        print("echoCancellation %s: %s" % (mode, json.dumps(results[mode])))
finally:
    if near: near.kill()
    for m in (m3, m2, m1):
        if m.isdigit(): pactl("unload-module", m)

off, on = results.get("off", {}), results.get("on", {})
if "steadyDb" in off and "steadyDb" in on:
    heard = off["steadyDb"] - off["silenceDb"]
    cut = off["steadyDb"] - on["steadyDb"]
    print("the track hears the page's own sound: %.1f dB above silence (needs > 20 for a valid run)" % heard)
    print("echo cancellation removes: %.1f dB" % cut)
    if m3:
        print("with the sound server's canceller in the path, the page's own sound is at %.1f dB (it was about -22.8 without)" % off["steadyDb"])
    print("VERDICT:", "invalid run" if heard < 20 else "cancels echo" if cut > 15 else "does NOT cancel echo")
