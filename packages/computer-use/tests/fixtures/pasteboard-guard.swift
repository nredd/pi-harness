// Saves every item and flavor of a pasteboard and puts them back. The snapshot lives only in this process, so
// clipboard contents never reach disk.
// Usage: pasteboard-guard <name|general> hold <probe> | seed[-rich|-mixed|-unsaveable] | check-altered | check-listed | dump | text <string> | release
import AppKit

let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2 else { exit(64) }
let pasteboard = arguments[0] == "general" ? NSPasteboard.general : NSPasteboard(name: NSPasteboard.Name(arguments[0]))

// An array, not a dictionary: flavor order is the writer's preference order. Nil data is a flavor this process
// cannot read, e.g. the UTF-16 text macOS derives from another process's RTF.
typealias Item = [(type: NSPasteboard.PasteboardType, data: Data?)]

/// Nil when the items cannot be listed: a failed read, or types with no item. No items and no types is an empty
/// pasteboard.
func listed(_ items: [NSPasteboardItem]?, _ types: [NSPasteboard.PasteboardType]?) -> [NSPasteboardItem]? {
  guard let items, !(items.isEmpty && !(types ?? []).isEmpty) else { return nil }
  return items
}

/// Nil when the items cannot be listed, so the caller never overwrites what it could not see.
func snapshot(_ board: NSPasteboard) -> [Item]? {
  guard let items = listed(board.pasteboardItems, board.types) else { return nil }
  return items.map { item in item.types.map { ($0, item.data(forType: $0)) } }
}

func write(_ items: [Item], to board: NSPasteboard) -> Bool {
  // Host-only: the original may be a host-only secret, and a plain clear would republish it as syncable.
  board.prepareForNewContents(with: .currentHostOnly)
  let objects = items.map { flavors -> NSPasteboardItem in
    let item = NSPasteboardItem()
    for flavor in flavors { if let data = flavor.data { item.setData(data, forType: flavor.type) } }
    return item
  }
  return objects.isEmpty || board.writeObjects(objects)
}

/// The first flavor of `saved` that `board` does not offer: unlisted, or listed with other bytes.
func missing(_ board: NSPasteboard, _ saved: [Item]) -> String? {
  guard let actual = snapshot(board), actual.count == saved.count else { return "an item" }
  for (now, then) in zip(actual, saved) {
    for flavor in then
    where !now.contains(where: { $0.type == flavor.type && (flavor.data == nil || $0.data == flavor.data) }) {
      return flavor.type.rawValue
    }
  }
  return nil
}

/// Proves on a scratch pasteboard, before anything is overwritten, that writing the readable flavors brings back
/// every listed one: macOS regenerates derived flavors, and nothing else may be dropped.
func unsaveable(_ saved: [Item]) -> String? {
  let scratch = NSPasteboard.withUniqueName()
  defer { scratch.releaseGlobally() }
  if write(saved, to: scratch) { return missing(scratch, saved) }
  return saved.joined().first { $0.data == nil }?.type.rawValue ?? "an item"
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
  guard let saved = snapshot(pasteboard) else {
    say("unreadable the pasteboard items")
    exit(0)
  }
  if let flavor = unsaveable(saved) {
    say("unreadable \(flavor)")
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
  var outcome = "restored"
  if !(written && count == before + 1) {
    guard let items = listed(pasteboard.pasteboardItems, pasteboard.types) else {
      say("unreadable")
      exit(1)
    }
    let text = pasteboard.string(forType: .string)
    if text == nil && (pasteboard.types ?? []).contains(.string) {
      say("unreadable")
      exit(1)
    }
    if text != arguments[2] && !items.isEmpty {
      // Someone copied after our probe: theirs is newer than the snapshot.
      say("superseded")
      break
    }
    // Our write is one change; more, with the probe on top, means a copy landed between snapshot and probe.
    if written && count > before + 1 && text == arguments[2] { outcome = "restored-after-lost-copy" }
  }
  if write(saved, to: pasteboard) && missing(pasteboard, saved) == nil {
    say(outcome)
  } else {
    say("mismatch")
    exit(1)
  }
case "seed":
  let custom = NSPasteboard.PasteboardType("dev.nredd.pi-computer-use.fixture")
  let ok = write(
    [
      [(.html, Data("<b>one</b>".utf8)), (.string, Data("one".utf8)), (custom, Data([0, 1, 2, 255]))],
      [(.string, Data("two é".utf8)), (custom, Data())],
    ], to: pasteboard)
  exit(ok ? 0 : 1)
case "seed-rich":
  // RTF from another process: macOS also lists UTF-16 text that the reader cannot fetch.
  pasteboard.clearContents()
  let rich = NSAttributedString(string: "rich é", attributes: [.font: NSFont.boldSystemFont(ofSize: 12)])
  exit(pasteboard.writeObjects([rich]) ? 0 : 1)
case "seed-mixed":
  // RTF, then two promises from a writer that is gone: the UTF-16 one is derived again from the RTF.
  let utf16 = NSPasteboard.PasteboardType("public.utf16-external-plain-text")
  let promise = NSPasteboard.PasteboardType("dev.nredd.pi-computer-use.promise")
  pasteboard.declareTypes([.rtf, utf16, promise], owner: nil)
  exit(pasteboard.setData(Data("{\\rtf1 rich}".utf8), forType: .rtf) ? 0 : 1)
case "check-altered":
  // Every flavor readable, one that cannot come back: a repeated type keeps only its last bytes.
  let twice = NSPasteboard.PasteboardType("dev.nredd.pi-computer-use.twice")
  say(unsaveable([[(.string, Data("kept".utf8)), (twice, Data([1])), (twice, Data([2]))]]) ?? "saveable")
case "check-listed":
  // What a failed or partial read looks like cannot be provoked on a real pasteboard.
  let one = [NSPasteboardItem()]
  let cases: [([NSPasteboardItem]?, [NSPasteboard.PasteboardType]?)] = [
    (nil, nil), (nil, [.tiff]), ([], [.tiff]), ([], []), ([], nil), (one, [.tiff]),
  ]
  say(cases.map { listed($0.0, $0.1) == nil ? "no" : "yes" }.joined(separator: " "))
case "seed-unsaveable":
  // A flavor promised by a writer that is gone: listed, unreadable and not derivable from the rest.
  pasteboard.declareTypes([NSPasteboard.PasteboardType("dev.nredd.pi-computer-use.promise"), .string], owner: nil)
  exit(pasteboard.setString("kept", forType: .string) ? 0 : 1)
case "dump":
  guard let saved = snapshot(pasteboard) else { exit(1) }
  let items = saved.map { flavors in
    flavors.map { [$0.type.rawValue, $0.data?.base64EncodedString() ?? NSNull()] as [Any] }
  }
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
