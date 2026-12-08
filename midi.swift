// CoreMIDI helper for the WING MCP server. Prints JSON.
//   wing-midi ports
//   wing-midi listen <seconds> [source name]
//   wing-midi panic <destination name>
//   wing-midi note <destination name> <channel 1-16> <note> <velocity> <milliseconds>
import CoreMIDI
import Foundation

func out(_ o: [String: Any]) -> Never {
  print(String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!)
  exit(o["error"] == nil ? 0 : 1)
}
func prop(_ o: MIDIObjectRef, _ k: CFString) -> String {
  var s: Unmanaged<CFString>?
  MIDIObjectGetStringProperty(o, k, &s)
  return (s?.takeRetainedValue() as String?) ?? ""
}
let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { out(["error": "usage: ports | listen | panic | note"]) }
var client = MIDIClientRef()
MIDIClientCreate("wing-mcp" as CFString, nil, nil, &client)
let sources = (0..<MIDIGetNumberOfSources()).map { MIDIGetSource($0) }
let dests = (0..<MIDIGetNumberOfDestinations()).map { MIDIGetDestination($0) }
let sourceNames = sources.map { prop($0, kMIDIPropertyDisplayName) }
let destNames = dests.map { prop($0, kMIDIPropertyDisplayName) }

func describe(_ b: [UInt8], _ j: Int) -> (String, Int) {
  let s = b[j], ch = Int(s & 15) + 1
  let d1 = j + 1 < b.count ? Int(b[j + 1]) : 0, d2 = j + 2 < b.count ? Int(b[j + 2]) : 0
  switch s & 0xF0 {
  case 0x90: return (d2 == 0 ? "note-off ch\(ch)" : "note-on ch\(ch)", 3)
  case 0x80: return ("note-off ch\(ch)", 3)
  case 0xB0: return ("cc ch\(ch) #\(d1)", 3)
  case 0xE0: return ("pitch-bend ch\(ch)", 3)
  case 0xA0: return ("poly-pressure ch\(ch)", 3)
  case 0xD0: return ("channel-pressure ch\(ch)", 2)
  case 0xC0: return ("program-change ch\(ch)", 2)
  case 0xF0:
    switch s {
    case 0xF8: return ("clock", 1)
    case 0xFE: return ("active-sensing", 1)
    case 0xFA: return ("start", 1)
    case 0xFB: return ("continue", 1)
    case 0xFC: return ("stop", 1)
    case 0xF0: return ("sysex", b.count - j)
    case 0xF7: return ("sysex-end", 1)
    default: return (String(format: "system 0x%02X", s), 1)
    }
  default: return ("data (running status or sysex body)", b.count - j)
  }
}

if mode == "ports" { out(["sources": sourceNames, "destinations": destNames]) }

if mode == "listen" {
  let seconds = min(30, max(0.5, args.count > 1 ? Double(args[1]) ?? 5 : 5))
  let only = args.count > 2 ? args[2] : nil
  if let o = only, !sourceNames.contains(o) { out(["error": "No MIDI source named \(o).", "sources": sourceNames]) }
  var counts: [Int: [String: Int]] = [:]
  var raw: [[String: Any]] = []
  let lock = NSLock()
  let t0 = Date()
  var port = MIDIPortRef()
  MIDIInputPortCreateWithBlock(client, "in" as CFString, &port) { list, ref in
    let idx = Int(bitPattern: ref) - 1000
    var p = list.pointee.packet
    for _ in 0..<list.pointee.numPackets {
      let n = Int(p.length)
      let bytes = withUnsafeBytes(of: p.data) { Array($0.prefix(n)) }
      lock.lock()
      var j = 0
      while j < bytes.count { let (k, len) = describe(bytes, j); counts[idx, default: [:]][k, default: 0] += 1; j += max(1, len) }
      let quiet = bytes.count == 1 && (bytes[0] == 0xFE || bytes[0] == 0xF8)
      if !quiet && raw.count < 60 {
        raw.append(["t": (Date().timeIntervalSince(t0) * 1000).rounded() / 1000, "source": sourceNames[idx], "hex": bytes.map { String(format: "%02X", $0) }.joined(separator: " ")])
      }
      lock.unlock()
      p = MIDIPacketNext(&p).pointee
    }
  }
  for (i, e) in sources.enumerated() where only == nil || sourceNames[i] == only {
    MIDIPortConnectSource(port, e, UnsafeMutableRawPointer(bitPattern: i + 1000))
  }
  RunLoop.current.run(until: Date().addingTimeInterval(seconds))
  lock.lock()
  var traffic: [String: Any] = [:]
  for (i, v) in counts { traffic[sourceNames[i]] = v }
  out(["seconds": seconds, "listened_to": only ?? "all sources", "traffic": traffic, "first_messages": raw])
}

if mode == "panic" || mode == "note" {
  guard args.count > 1, let di = destNames.firstIndex(of: args[1]) else { out(["error": "No MIDI destination with that name.", "destinations": destNames]) }
  var port = MIDIPortRef()
  MIDIOutputPortCreate(client, "out" as CFString, &port)
  func send(_ bytes: [UInt8]) {
    var list = MIDIPacketList()
    let p = MIDIPacketListInit(&list)
    _ = MIDIPacketListAdd(&list, 1024, p, 0, bytes.count, bytes)
    MIDISend(port, dests[di], &list)
  }
  if mode == "panic" {
    for ch in 0..<16 { send([0xB0 | UInt8(ch), 123, 0]); send([0xB0 | UInt8(ch), 64, 0]); send([0xE0 | UInt8(ch), 0x00, 0x40]); usleep(2000) }
    usleep(200_000)
    out(["sent_to": args[1], "messages": 48, "what": "all-notes-off, sustain off and pitch-bend centre on all 16 channels"])
  }
  guard args.count > 5, let ch = Int(args[2]), let note = Int(args[3]), let vel = Int(args[4]), let ms = Int(args[5]),
        (1...16).contains(ch), (0...127).contains(note), (1...127).contains(vel) else { out(["error": "note needs: destination channel note velocity milliseconds"]) }
  send([0x90 | UInt8(ch - 1), UInt8(note), UInt8(vel)])
  usleep(UInt32(min(10_000, max(20, ms))) * 1000)
  send([0x80 | UInt8(ch - 1), UInt8(note), 0])
  usleep(100_000)
  out(["sent_to": args[1], "channel": ch, "note": note, "velocity": vel, "milliseconds": ms])
}
out(["error": "unknown mode \(mode)"])
