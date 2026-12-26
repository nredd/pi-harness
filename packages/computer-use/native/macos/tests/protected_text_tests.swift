import ApplicationServices
import Foundation

/// Records every attribute read behind the text outputs; each read answers with a recognisable string.
private final class TextLog {
    var reads: [String] = []
}

/// Every way a live classification fails to decide, decoded by the real classifier.
private let failedClassifications: [(String, () -> Bool?)] = [
    ("an AX error", { classifyProtection { _ in protectionStringRead(status: .failure, value: nil) } }),
    ("a timeout", { classifyProtection { _ in protectionStringRead(status: .cannotComplete, value: nil) } }),
    ("a malformed reply", { classifyProtection { _ in protectionStringRead(status: .success, value: 1) } }),
    ("an absent role", { classifyProtection { _ in protectionStringRead(status: .noValue, value: nil) } }),
    ("an unread subrole", { classifyProtection { $0 == kAXRoleAttribute ? .value("AXTextField") : .failed } }),
]

private func textFixture(_ verdict: @escaping () -> Bool?) -> (bridge: Bridge, ref: String, element: AXUIElement, log: TextLog) {
    let log = TextLog()
    let refStore = AXRefStore()
    let element = AXUIElementCreateApplication(Int32.max)
    let reads = TextReads(protection: { _ in verdict() }, read: { _, attribute in
        log.reads.append(attribute as String)
        return .value("leak-\(attribute)")
    })
    let bridge = Bridge(activityGlow: nil, readSession: { nil }, inputSink: forbiddenInputSink, refStore: refStore, textReads: reads)
    return (bridge, refStore.storeElement(element), element, log)
}

private func readText(_ bridge: Bridge, _ ref: String) throws -> Any {
    try bridge.handleRequest(["cmd": "axReadText", "elementRef": ref], clientID: nil)
}

private func refusal(_ bridge: Bridge, _ ref: String) -> BridgeFailure? {
    do {
        _ = try readText(bridge, ref)
        return nil
    } catch {
        return error as? BridgeFailure
    }
}

/// Helper text outputs (`getUserContext`, `axWaitFor`, `axReadText`, ref refinding) need a successful live
/// classification (#1902). Text-entry readbacks are covered in `act_tests.swift`.
func runProtectedTextAssertions() throws {
    for (label, verdict) in failedClassifications {
        expect(verdict() == nil, "\(label) is undecided")
        let (bridge, ref, element, log) = textFixture(verdict)
        let context = bridge.focusedElementContext(element)
        expect(context.count == 5 && context.values.allSatisfy { $0 as? String == "" }, "\(label): user context carries no text: \(context)")
        let payload = bridge.elementPayload(element: element, key: "target")
        for field in ["role", "subrole", "title", "description", "identifier", "value"] {
            expect(payload[field] as? String == "", "\(label): the wait target's \(field) is empty")
        }
        expect(bridge.waitFieldRead(element, .value) == .failed, "\(label): a wait cannot match an unclassified value")
        expect(bridge.displayValue(element).isEmpty, "\(label): refinding reads no value")
        expect(refusal(bridge, ref)?.code == "text_unavailable", "\(label): read_text is refused")
        expect(log.reads.isEmpty, "\(label): no attribute is read: \(log.reads)")
    }

    let secure = textFixture { true }
    expect(secure.bridge.focusedElementContext(secure.element)["value"] as? String == "", "a secure field's context has no value")
    let secureTarget = secure.bridge.elementPayload(element: secure.element, key: "target")
    expect(secureTarget["value"] as? String == "" && secureTarget["title"] as? String == "leak-AXTitle", "a secure target keeps its labels, not its value")
    expect(secure.bridge.waitFieldRead(secure.element, .value) == .value(""), "a secure value matches as empty")
    expect(secure.bridge.displayValue(secure.element).isEmpty, "a secure value is never displayed")
    expect(refusal(secure.bridge, secure.ref)?.code == "secure_text_unreadable", "read_text refuses a secure field")
    expect(!secure.log.reads.contains(kAXValueAttribute), "a secure AXValue is never read: \(secure.log.reads)")

    let open = textFixture { false }
    expect(open.bridge.focusedElementContext(open.element)["value"] as? String == "leak-AXValue", "a classified value reaches the context")
    expect(open.bridge.elementPayload(element: open.element, key: "target")["identifier"] as? String == "leak-AXIdentifier", "a classified target keeps its text")
    expect(open.bridge.waitFieldRead(open.element, .value) == .value("leak-AXValue"), "a classified value can be waited for")
    for (field, attribute) in [(AXWaitField.role, kAXRoleAttribute), (.title, kAXTitleAttribute), (.description, kAXDescriptionAttribute)] {
        expect(open.bridge.waitFieldRead(open.element, field) == .value("leak-\(attribute)"), "a wait reads \(attribute)")
    }
    let page = try readText(open.bridge, open.ref) as? [String: Any]
    expect(page?["text"] as? String == "leak-AXValue", "read_text returns a classified value")
    print("macos protected text assertions passed")
}
