// touchfill's approval prompt on macOS.
//
// Reads one request as JSON on stdin and writes one answer as JSON on stdout. The answer "approve"
// can only come from LocalAuthentication succeeding, which needs a finger on Touch ID (or, if the
// person chose it in config, an Apple Watch or the Mac's login password). There is no flag,
// environment variable or input field that makes it say yes.
//
// Build: swiftc -O -swift-version 5 approve.swift -o touchfill-approve   (touchfill does this itself)

import AppKit
import Foundation
import LocalAuthentication

struct Candidate: Codable { let id: String; let title: String; let username: String; let hosts: [String] }
struct Request: Codable {
  let kind: String
  let agent: String?
  let site: String?
  let reason: String?
  let candidates: [Candidate]?
  let code: String?
  let policy: String?
  let timeoutSeconds: Double?
}
struct Answer: Codable { let decision: String; let itemIds: [String]; let detail: String }

func answer(_ decision: String, _ ids: [String] = [], _ detail: String = "") -> Never {
  if let data = try? JSONEncoder().encode(Answer(decision: decision, itemIds: ids, detail: detail)) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
  }
  exit(0)
}

// Only plain, single-line text reaches the prompt (the broker already cleaned it; this is a second net).
func clean(_ s: String?, _ max: Int = 120) -> String {
  let raw = (s ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) && !($0.value >= 0x202A && $0.value <= 0x202E) && !($0.value >= 0x2066 && $0.value <= 0x2069) }
  var t = String(String.UnicodeScalarView(raw)).trimmingCharacters(in: .whitespacesAndNewlines)
  if t.count > max { t = String(t.prefix(max - 3)) + "..." }
  return t
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let req = try? JSONDecoder().decode(Request.self, from: input) else { answer("error", [], "unreadable request") }

let policy: LAPolicy
switch req.policy ?? "biometrics" {
case "owner": policy = .deviceOwnerAuthentication
case "biometrics-or-watch": policy = .deviceOwnerAuthenticationWithBiometricsOrWatch
default: policy = .deviceOwnerAuthenticationWithBiometrics
}

let probe = LAContext()
var probeError: NSError?
if req.kind == "probe" {
  answer(probe.canEvaluatePolicy(policy, error: &probeError) ? "available" : "unavailable", [], clean(probeError?.localizedDescription))
}

let timeout = max(10, min(req.timeoutSeconds ?? 120, 600))
DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { answer("timeout", [], "no answer in \(Int(timeout)) seconds") }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

var chosen: Candidate? = nil
var touchReason = ""

if req.kind == "login" {
  let cands = req.candidates ?? []
  if cands.isEmpty { answer("deny", [], "nothing to approve") }
  let site = clean(req.site, 80)
  let alert = NSAlert()
  alert.messageText = "An agent wants to sign in to \(site)"
  let why = clean(req.reason, 160)
  alert.informativeText = "Agent, by its own description: \(clean(req.agent, 40))\nIts reason: \(why.isEmpty ? "(none given)" : why)\n\nChoose the login to use. Your fingerprint confirms the choice; the agent never sees the password."
  alert.addButton(withTitle: "Continue")
  alert.addButton(withTitle: "Deny")
  let popup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 360, height: 26), pullsDown: false)
  for c in cands { popup.addItem(withTitle: "\(clean(c.title, 50))  \u{00B7}  \(clean(c.username, 60))") }
  alert.accessoryView = popup
  app.activate(ignoringOtherApps: true)
  if alert.runModal() != .alertFirstButtonReturn { answer("deny", [], "denied in the chooser") }
  let pick = cands[max(0, popup.indexOfSelectedItem)]
  chosen = pick
  touchReason = "let \(clean(req.agent, 40)) sign in to \(site) as \(clean(pick.username, 60)) (\(clean(pick.title, 50)))"
} else if req.kind == "pair" {
  touchReason = "pair a browser extension that shows the code \(clean(req.code, 12))"
} else {
  answer("deny", [], "unknown request kind")
}

let ctx = LAContext()
ctx.localizedFallbackTitle = policy == .deviceOwnerAuthentication ? nil : ""
var canError: NSError?
guard ctx.canEvaluatePolicy(policy, error: &canError) else {
  answer("unavailable", [], "this Mac cannot ask for approval: \(clean(canError?.localizedDescription))")
}
ctx.evaluatePolicy(policy, localizedReason: touchReason) { ok, err in
  if ok { answer("approve", chosen.map { [$0.id] } ?? [], "approved with \(policy == .deviceOwnerAuthentication ? "Touch ID or password" : "Touch ID")") }
  answer("deny", [], clean(err?.localizedDescription ?? "not approved"))
}
app.run()
