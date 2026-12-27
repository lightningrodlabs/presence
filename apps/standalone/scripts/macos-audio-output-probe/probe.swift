// Measures, with no person listening, how a WKWebView page's sound can be
// played on a chosen output on macOS. The macOS counterpart of
// ../audio-output-probe.py.
//
// Build and run (from this directory; it reads index.html from the cwd):
//
//   swiftc -swift-version 5 -O probe.swift -o probe \
//     -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
//   ./probe steps-bridge.json      # or steps-gesture.json
//   ./probe --watch                # only print which devices run, for 8 s
//
// It opens a small window that stays on top, asks for the microphone (the
// page hears its own tone through it), plays 1 kHz tones of about 1 s at
// low gain on real outputs, and closes its AudioContext at the end and on
// its 120 s timeout. Run it with the display awake and the screen unlocked:
// a locked screen throttles the page, drops the synthetic click, and a
// sleeping HDMI monitor plays nothing.
//
// A steps file is a list of [how, phase, arg]. `how` is how the page code
// is started: "timer" (a page timer armed at load: no user gesture), "eval"
// (evaluateJavaScript) or "click" (a synthetic NSEvent click, a real user
// gesture to WebKit; arg.on = "pointerdown" runs it in that handler).
//
// Evidence per run: RUNNING lines are CoreAudio's
// kAudioDevicePropertyDeviceIsRunningSomewhere per device (a device that
// another app already plays on tells nothing), and micPeak against micNoise
// is the tone heard by the microphone. delaysMs is tone onset to
// microphone, comparable only between runs on the same output.
//
// Results of 2026-12-26, macOS 26.6.2 (25G83), WebKit 21624.5.1.11.3:
//   - HTMLMediaElement.setSinkId exists; AudioContext.setSinkId and
//     selectAudioOutput do not. enumerateDevices lists no output before
//     the first capture.
//   - The bridge (AudioContext -> MediaStreamAudioDestinationNode -> <audio>
//     with setSinkId) played on the chosen device, on each of three outputs,
//     with the element in the page or detached, and with nothing connected
//     to ctx.destination.
//   - On the same output the bridge was about 46 ms later than
//     ctx.destination (291 against 245 ms, five bursts each, twice). After
//     50 s of continuous play one run read 311 to 335 ms against 313 to 316
//     before; whether the delay grows over a long call is not established.
//   - setSinkId is refused with NotAllowedError outside a user gesture, for
//     '' too. Inside a click or pointerdown handler several calls pass, and
//     calls chained from the click passed at 1.5 s and 3 s and were refused
//     at 9 s. evaluateJavaScript allows the first synchronous call only.
//   - A sink set in the click on an element with no source still held when
//     a stream was attached and played 13 s later with no gesture.
import Cocoa
import WebKit
import CoreAudio

setvbuf(stdout, nil, _IOLBF, 0)
let T0 = Date()
func stamp() -> String { String(format: "%7.2f", Date().timeIntervalSince(T0)) }

// ---- CoreAudio ----
func prop<T>(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ zero: T) -> T {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  var v = zero; var s = UInt32(MemoryLayout<T>.size)
  AudioObjectGetPropertyData(id, &a, 0, nil, &s, &v); return v
}
func devices() -> [AudioObjectID] {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var s: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s)
  var ids = [AudioObjectID](repeating: 0, count: Int(s) / MemoryLayout<AudioObjectID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &ids); return ids
}
func name(_ id: AudioObjectID) -> String {
  var a = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var cf: Unmanaged<CFString>? = nil; var s = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  AudioObjectGetPropertyData(id, &a, 0, nil, &s, &cf); return (cf?.takeRetainedValue() as String?) ?? "?"
}
func hasOutput(_ id: AudioObjectID) -> Bool {
  var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
  var s: UInt32 = 0; AudioObjectGetPropertyDataSize(id, &a, 0, nil, &s); return s > 0
}
func hasInput(_ id: AudioObjectID) -> Bool {
  var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
  var s: UInt32 = 0; AudioObjectGetPropertyDataSize(id, &a, 0, nil, &s); return s > 0
}
func running() -> String {
  devices().filter { prop($0, kAudioDevicePropertyDeviceIsRunningSomewhere, kAudioObjectPropertyScopeGlobal, UInt32(0)) != 0 }
    .map { "\(name($0))[\(hasInput($0) ? "in" : "")\(hasOutput($0) ? "out" : "")]" }.sorted().joined(separator: ", ")
}
let defOut = prop(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, AudioObjectID(0))
print("\(stamp()) devices: " + devices().map { "\(name($0))[\(hasInput($0) ? "in" : "")\(hasOutput($0) ? "out" : "")]" }.joined(separator: ", "))
print("\(stamp()) default output: \(name(defOut))")

if CommandLine.arguments.contains("--watch") {  // only watch CoreAudio (for the afplay check)
  var last = "?"; let end = Date().addingTimeInterval(8)
  while Date() < end { let r = running(); if r != last { print("\(stamp()) RUNNING: {\(r)}"); last = r }; usleep(50_000) }
  exit(0)
}

// ---- steps: how (timer|eval|click), phase, arg JSON ----
let stepsPath = CommandLine.arguments[1]
let steps = try! JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: stepsPath))) as! [[Any]]

final class Handler: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKUIDelegate {
  var web: WKWebView!; var win: NSWindow!; var idx = 0
  func webView(_ w: WKWebView, start t: WKURLSchemeTask) {
    let d = try! Data(contentsOf: URL(fileURLWithPath: "index.html"))
    t.didReceive(HTTPURLResponse(url: t.request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/html"])!)
    t.didReceive(d); t.didFinish()
  }
  func webView(_ w: WKWebView, stop t: WKURLSchemeTask) {}
  func webView(_ w: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame f: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    print("\(stamp()) capture permission asked, granting"); decisionHandler(.grant)
  }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    print("\(stamp()) PAGE \(m.body)")
    let s = m.body as! String
    if s.contains("\"k\":\"loaded\"") || s.contains("\"k\":\"done\"") { DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { self.next() } }
  }
  func next() {
    guard idx < steps.count else { print("\(stamp()) all steps done"); exit(0) }
    let st = steps[idx]; idx += 1
    let how = st[0] as! String, ph = st[1] as! String
    let arg = String(data: try! JSONSerialization.data(withJSONObject: st.count > 2 ? st[2] : [:] as [String: Any]), encoding: .utf8)!
    print("\(stamp()) STEP \(idx) \(how) \(ph) \(arg)")
    switch how {
    case "eval": web.evaluateJavaScript("window.ev(\(idx),'\(ph)',\(arg)); 0")
    case "timer":
      // the queue is filled from a second, isolated content world call so the page timer runs it
      web.evaluateJavaScript("window.q.push({id:\(idx),name:'\(ph)',arg:\(arg)}); 0")
    case "click":
      web.evaluateJavaScript("window.clickCmd={id:\(idx),name:'\(ph)',arg:\(arg)}; 0") { _, _ in
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.click() }   // well past any eval gesture
      }
    default: fatalError(how)
    }
  }
  func click() {
    let p = NSPoint(x: 100, y: 100)
    for (t, n) in [(NSEvent.EventType.leftMouseDown, 1), (.leftMouseUp, 1)] {
      let e = NSEvent.mouseEvent(with: t, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: win.windowNumber, context: nil, eventNumber: 0, clickCount: n, pressure: 1)!
      win.sendEvent(e)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let h = Handler()
let cfg = WKWebViewConfiguration()
cfg.setURLSchemeHandler(h, forURLScheme: "probe")
cfg.userContentController.add(h, name: "probe")
cfg.mediaTypesRequiringUserActionForPlayback = []
let win = NSWindow(contentRect: NSRect(x: 50, y: 50, width: 300, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
let web = WKWebView(frame: win.contentView!.bounds, configuration: cfg)
web.uiDelegate = h; h.web = web; h.win = win
win.contentView!.addSubview(web); win.title = "audio output probe"; win.level = .floating; win.makeKeyAndOrderFront(nil); win.orderFrontRegardless()
let napToken = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "audio probe")
_ = napToken
app.activate(ignoringOtherApps: true)
var last = "?"
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in let r = running(); if r != last { print("\(stamp()) RUNNING: {\(r)}"); last = r } }
Timer.scheduledTimer(withTimeInterval: 120, repeats: false) { _ in
  print("\(stamp()) TIMEOUT, cleaning up"); web.evaluateJavaScript("phases.cleanup()") { _, _ in exit(2) } }
web.load(URLRequest(url: URL(string: "probe://localhost/index.html")!))
app.run()
