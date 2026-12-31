// Loads pages in the system WKWebView and records a PNG snapshot,
// script errors and console errors, and a few measurements. Run by webkit-check.ts, which starts
// `factory up --demo` and writes the report; see apps/mac/docs/webkit-check.md.
//
// A dev-only check, not part of the app: the app stays TypeScript (ADR-0010). Swift is the only
// scriptable way to drive the system WKWebView itself, and it snapshots its own (off-screen)
// view, which needs no screen-recording permission.
//
// Usage: webkit-check <base url> <out dir> <theme>:<path> ...
import AppKit
import WebKit

let args = CommandLine.arguments
guard args.count >= 4 else {
  FileHandle.standardError.write("usage: webkit-check <base url> <out dir> <theme>:<path> ...\n".data(using: .utf8)!)
  exit(2)
}
let base = args[1]
let outDir = URL(fileURLWithPath: args[2], isDirectory: true)
let jobs: [(theme: String, path: String)] = args[3...].map { job in
  let parts = job.split(separator: ":", maxSplits: 1).map(String.init)
  return (parts[0], parts[1])
}
let width = 1280.0
let height = 840.0
let settleSeconds = 2.5

// Reports script errors, unhandled rejections and console.error/warn to the native side.
let probe = """
(() => {
  const post = (kind, text) => { try { webkit.messageHandlers.probe.postMessage(kind + ": " + text); } catch {} };
  addEventListener("error", (e) => post("error", (e.message || String(e.error)) + " @ " + (e.filename || "") + ":" + (e.lineno || 0)), true);
  addEventListener("unhandledrejection", (e) => post("rejection", String(e.reason && (e.reason.stack || e.reason))));
  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...a) => { post("console." + level, a.map((x) => x instanceof Error ? (x.stack || x.message) : typeof x === "object" ? JSON.stringify(x) : String(x)).join(" ")); original(...a); };
  }
})();
"""

// What the page shows once it has settled.
let measure = """
(() => {
  const main = document.querySelector("main") || document.body;
  const css = (q) => { try { return CSS.supports(q); } catch { return false; } };
  return JSON.stringify({
    url: location.pathname + location.search,
    title: document.title,
    theme: document.documentElement.dataset.theme || null,
    prefersDark: matchMedia("(prefers-color-scheme: dark)").matches,
    heading: (document.querySelector("main h1, h1")?.innerText || "").slice(0, 120),
    mainText: (main.innerText || "").length,
    bodyText: (document.body.innerText || "").slice(0, 400),
    overflowX: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    errorBoundary: /something went wrong|unexpected application error/i.test(document.body.innerText || ""),
    background: getComputedStyle(document.body).backgroundColor,
    color: getComputedStyle(document.body).color,
    supports: {
      colorMix: css("color: color-mix(in srgb, red 50%, blue)"),
      has: css("selector(:has(a))"),
      container: css("container-type: inline-size"),
      textWrapBalance: css("text-wrap: balance"),
      subgrid: css("grid-template-columns: subgrid"),
      backdropFilter: css("backdrop-filter: blur(2px)"),
      dvh: css("height: 100dvh"),
      popover: typeof HTMLElement.prototype.showPopover === "function",
      startingStyle: typeof CSSStartingStyleRule !== "undefined",
      property: typeof CSSPropertyRule !== "undefined",
    },
    userAgent: navigator.userAgent,
  });
})();
"""

final class Checker: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
  var window: NSWindow!
  var webView: WKWebView!
  var index = 0
  var messages: [String] = []
  var results: [[String: Any]] = []
  var loaded = false

  func start() {
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    window = NSWindow(
      contentRect: NSRect(x: -20000, y: -20000, width: width, height: height),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    next()
  }

  /** A fresh web view per page: no state carried over except what the page itself stores. */
  func makeWebView(theme: String) {
    webView?.removeFromSuperview()
    let config = WKWebViewConfiguration()
    let controller = WKUserContentController()
    controller.add(self, name: "probe")
    controller.addUserScript(WKUserScript(source: probe, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    // The web app's own theme switch (apps/web/src/theme/prefs.tsx) reads this first.
    controller.addUserScript(WKUserScript(
      source: "try { localStorage.setItem('sf.theme', '\(theme)'); } catch {}",
      injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController = controller
    config.websiteDataStore = .nonPersistent()
    webView = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
    webView.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
    webView.navigationDelegate = self
    window.contentView = webView
    window.orderFrontRegardless()
  }

  func next() {
    guard index < jobs.count else { finish(); return }
    let job = jobs[index]
    messages = []
    loaded = false
    makeWebView(theme: job.theme)
    webView.load(URLRequest(url: URL(string: base + job.path)!))
    // A page that never finishes loading still gets measured.
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [index] in
      if self.index == index && !self.loaded { self.messages.append("timeout: no load event in 20 s"); self.capture() }
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard !loaded else { return }
    loaded = true
    DispatchQueue.main.asyncAfter(deadline: .now() + settleSeconds) { self.capture() }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    messages.append("navigation failed: \(error.localizedDescription)")
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    messages.append("navigation failed: \(error.localizedDescription)")
    loaded = true
    capture()
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    messages.append(String(describing: message.body))
  }

  func capture() {
    let job = jobs[index]
    let name = "\(job.theme)-\(slug(job.path))"
    webView.evaluateJavaScript(measure) { value, error in
      var result: [String: Any] = ["theme": job.theme, "path": job.path, "file": "\(name).png"]
      if let text = value as? String, let data = text.data(using: .utf8),
        let json = try? JSONSerialization.jsonObject(with: data) {
        result["page"] = json
      } else {
        result["page"] = NSNull()
        self.messages.append("measure failed: \(error?.localizedDescription ?? "no value")")
      }
      let snapshot = WKSnapshotConfiguration()
      snapshot.rect = NSRect(x: 0, y: 0, width: width, height: height)
      self.webView.takeSnapshot(with: snapshot) { image, error in
        if let image = image, let tiff = image.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
          try? png.write(to: outDir.appendingPathComponent("\(name).png"))
        } else {
          self.messages.append("snapshot failed: \(error?.localizedDescription ?? "no image")")
        }
        result["messages"] = self.messages
        self.results.append(result)
        FileHandle.standardError.write("webkit-check: \(job.theme) \(job.path): \(self.messages.count) messages\n".data(using: .utf8)!)
        self.index += 1
        self.next()
      }
    }
  }

  func finish() {
    let data = try! JSONSerialization.data(withJSONObject: results, options: [.prettyPrinted, .sortedKeys])
    try! data.write(to: outDir.appendingPathComponent("results.json"))
    exit(0)
  }

  func slug(_ path: String) -> String {
    let s = path.map { $0.isLetter || $0.isNumber ? String($0) : "-" }.joined()
    let trimmed = s.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return trimmed.isEmpty ? "inbox" : trimmed
  }
}

let app = NSApplication.shared
// No Dock icon, no menu bar: an accessory process with one off-screen window.
app.setActivationPolicy(.accessory)
let checker = Checker()
DispatchQueue.main.async { checker.start() }
// The whole check must end; a stuck page shouldn't hold it forever.
DispatchQueue.main.asyncAfter(deadline: .now() + Double(jobs.count) * 30 + 30) {
  FileHandle.standardError.write("webkit-check: timed out\n".data(using: .utf8)!)
  exit(3)
}
app.run()
