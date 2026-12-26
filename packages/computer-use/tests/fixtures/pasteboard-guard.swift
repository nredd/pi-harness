// Saves every item and flavor of a pasteboard and puts them back. The snapshot lives only in this process, so
// clipboard contents never reach disk.
// Usage: pasteboard-guard <name|general> hold <probe> | seed | dump | text <string> | release
import AppKit

let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2 else { exit(64) }
let pasteboard = arguments[0] == "general" ? NSPasteboard.general : NSPasteboard(name: NSPasteboard.Name(arguments[0]))

// An array, not a dictionary: flavor order is the writer's preference order.
typealias Item = [(type: NSPasteboard.PasteboardType, data: Data)]

/// Nil when anything cannot be read, so the caller never overwrites what it could not put back.
func snapshot() -> [Item]? {
  guard let items = pasteboard.pasteboardItems else { return nil }
  if items.isEmpty && !(pasteboard.types ?? []).isEmpty { return nil }
  var saved: [Item] = []
  for item in items {
    var flavors: Item = []
    for type in item.types {
      guard let data = item.data(forType: type) else { return nil }
      flavors.append((type, data))
    }
    saved.append(flavors)
  }
  return saved
}

func write(_ items: [Item]) -> Bool {
  // Host-only: the original may be a host-only secret, and a plain clear would republish it as syncable.
  pasteboard.prepareForNewContents(with: .currentHostOnly)
  let objects = items.map { flavors -> NSPasteboardItem in
    let item = NSPasteboardItem()
    for flavor in flavors { item.setData(flavor.data, forType: flavor.type) }
    return item
  }
  return objects.isEmpty || pasteboard.writeObjects(objects)
}

func holds(_ actual: [Item], _ saved: [Item]) -> Bool {
  actual.count == saved.count && zip(actual, saved).allSatisfy { now, then in
    then.allSatisfy { flavor in now.contains { $0.type == flavor.type && $0.data == flavor.data } }
  }
}

func say(_ line: String) {
  print(line)
  fflush(stdout)
}

switch arguments[1] {
case "hold" where arguments.count == 3:
  // Ctrl-C reaches the whole process group: survive it, and restore once the parent's end of stdin closes.
  for name in [SIGINT, SIGTERM, SIGHUP, SIGPIPE] { signal(name, SIG_IGN) }
  let before = pasteboard.changeCount
  guard let saved = snapshot() else {
    say("unreadable")
    exit(0)
  }
  say("ready")
  var written = false
  while let line = readLine() { written = written || line == "written" }
  let count = pasteboard.changeCount
  if count == before {
    say("unchanged")
    break
  }
  // One change after a confirmed write is that write. Decide without reading it: macOS can refuse to show a
  // terminal another process's clipboard, and a refused read must not pass for a newer copy.
  if !(written && count == before + 1) {
    let text = pasteboard.string(forType: .string)
    if text == nil && (pasteboard.types ?? []).contains(.string) {
      say("unreadable")
      exit(1)
    }
    if text != arguments[2] && !(pasteboard.pasteboardItems ?? []).isEmpty {
      // Someone copied after our probe: theirs is newer than the snapshot.
      say("superseded")
      break
    }
  }
  if write(saved), let restored = snapshot(), holds(restored, saved) {
    say("restored")
  } else {
    say("mismatch")
    exit(1)
  }
case "seed":
  let custom = NSPasteboard.PasteboardType("dev.nredd.pi-computer-use.fixture")
  let ok = write([
    [(.html, Data("<b>one</b>".utf8)), (.string, Data("one".utf8)), (custom, Data([0, 1, 2, 255]))],
    [(.string, Data("two é".utf8)), (custom, Data())],
  ])
  exit(ok ? 0 : 1)
case "dump":
  guard let saved = snapshot() else { exit(1) }
  let items = saved.map { flavors in flavors.map { [$0.type.rawValue, $0.data.base64EncodedString()] } }
  say(String(decoding: try! JSONSerialization.data(withJSONObject: items), as: UTF8.self))
case "text" where arguments.count == 3:
  // The same two calls as the helper's `writeClipboard`.
  pasteboard.clearContents()
  exit(pasteboard.setString(arguments[2], forType: .string) ? 0 : 1)
case "release":
  pasteboard.releaseGlobally()
default:
  exit(64)
}
