import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO

/// Drive `Bridge.handleRequest`'s `look` past ownership to a stored look: AX root resolution, scope refs,
/// image and semantic geometry, the outline walk, the look record and base-look ref transfer. The root is
/// an application handle for a pid above the macOS pid range, stored as a native window ref, so every AX
/// read fails at once and no process receives the `AXEnhancedUserInterface` setters. The window owner and
/// the capture are injected; the capture returns an in-memory bitmap. Pairing reads the live CG window
/// list (read-only), where no window has that pid. The injected OCR reader samples the bitmap instead of invoking Vision.
func runLookAssertions() throws {
    let absentPid = Int32.max - 4
    let frame = CGRect(x: 100, y: 50, width: 200, height: 100)
    guard let bitmap = lookBitmap(width: 400, height: 200) else {
        expect(false, "a 400x200 RGBA bitmap context builds")
        return
    }
    let refStore = AXRefStore()
    let bridge = Bridge(activityGlow: nil, readSession: { nil }, inputSink: forbiddenInputSink, refStore: refStore)
    let root = AXUIElementCreateApplication(absentPid)
    let rootRef = refStore.storeWindow(root)
    var trace: [String] = []
    let secure = AXUIElementCreateApplication(absentPid - 2)
    let ordinary = AXUIElementCreateApplication(absentPid - 3)
    let secure2 = AXUIElementCreateApplication(absentPid - 5)
    let upper = CGRect(x: 110.25, y: 60.25, width: 30, height: 20)
    let lower = CGRect(x: 210.25, y: 105.25, width: 30, height: 20)
    var before: [AXUIElement: CGRect] = [:]
    var after: [AXUIElement: CGRect] = [:]
    var beforeReadable: [AXUIElement: CGRect] = [:]
    var afterReadable: [AXUIElement: CGRect] = [:]
    var unreadAfter = false
    var unreadBefore = false
    var changedTree = false
    var changedFrame = false
    var checkedOCR = false
    var capturedBitmap = bitmap
    func look(_ request: [String: Any]) throws -> [String: Any] {
        var full = request
        full["cmd"] = "look"
        let reply = try bridge.handleRequest(full, clientID: nil, lookWindowOwner: { id in
            trace.append("owner:\(id)")
            return absentPid
        }, lookCapture: { id in
            trace.append("capture:\(id)")
            return CapturedWindowImage(image: capturedBitmap, windowId: id, frame: frame)
        }, lookProtectionWalk: { element, pid, id, _ in
            expect(CFEqual(element, root) && pid == absentPid && id == 42, "protection scans the full resolved window")
            let isAfter = trace.contains("capture:42")
            trace.append(isAfter ? "after" : "before")
            let rects = isAfter ? after : before
            let readable = isAfter ? afterReadable : beforeReadable
            let extra = isAfter && changedTree ? [ordinary] : []
            return try ProtectionWalk.read(root: element, frame: isAfter && changedFrame ? frame.offsetBy(dx: 1, dy: 0) : frame,
                expired: { false }, children: { CFEqual($0, element) ? Array(rects.keys) + Array(readable.keys) + extra : [] },
                isProtected: { (isAfter ? unreadAfter : unreadBefore) ? nil : rects[$0] != nil }, rect: { rects[$0] ?? readable[$0] })
        }, lookOCR: { image, width, height in
            trace.append("ocr")
            checkedOCR = true
            expect(width == 400 && height == 200, "OCR gets output dimensions")
            expect(lookBlue(image, x: 50, y: 40) == false && lookBlue(image, x: 250, y: 130) == false,
                "OCR sees both masks, including the rect only seen before capture")
            expect(lookBlue(image, x: 350, y: 180) == true, "OCR still sees unrelated pixels")
            return []
        })
        guard let object = reply as? [String: Any] else {
            expect(false, "look: expected an object reply, got \(reply)")
            return [:]
        }
        return object
    }
    func refused(_ code: String, _ message: String, _ request: [String: Any]) {
        do {
            let reply = try look(request)
            expect(false, "look: expected \(code), got a reply with lookId \(reply["lookId"] ?? "none")")
        } catch let error as BridgeFailure {
            expect(error.code == code && error.message == message, "look: expected \(code) '\(message)', got \(error.code) '\(error.message)'")
        } catch {
            expect(false, "look: unexpected \(error)")
        }
    }

    // The AX root must be the stored ref of the resolved owner; nothing falls back to another window.
    let otherRef = refStore.storeWindow(AXUIElementCreateApplication(absentPid - 1))
    for windowRef in [nil, "w-stale", otherRef] as [String?] {
        trace = []
        var request: [String: Any] = ["windowId": 42, "includeImage": true, "readText": "never"]
        request["windowRef"] = windowRef
        refused("root_not_found", "Root is not available through Accessibility", request)
        expect(trace == ["owner:42"], "an unresolvable AX root \(windowRef ?? "nil") fails before capture, got \(trace)")
    }
    expect(refStore.elementCount == 0, "a look that fails before its outline mints no element refs")

    // A scope ref must name the root or one of its descendants.
    let unrelatedRef = refStore.storeElement(AXUIElementCreateApplication(absentPid - 1))
    for scopeRef in ["e-stale", unrelatedRef] {
        refused("element_ref_invalid", "Scope ref is stale or outside the target root", ["windowId": 42, "windowRef": rootRef, "scopeRef": scopeRef, "includeImage": false, "readText": "never"])
    }

    // An image look downscales the capture, maps rects into it and records its geometry.
    trace = []
    let image = try look(["pid": Int(absentPid), "windowId": 42, "windowRef": rootRef, "maxDimension": 100, "readText": "auto"])
    expect(trace == ["owner:42", "before", "capture:42", "after"], "an image look brackets capture with two AX walks, got \(trace)")
    expect(image["lookId"] as? String == "look_1", "the first stored look is look_1")
    let imageWindow = image["window"] as? [String: Any] ?? [:]
    expect(imageWindow["windowId"] as? Int == 42 && imageWindow["rootRef"] as? String == rootRef, "the look names the requested window id and root ref")
    expect(imageWindow["kind"] as? String == "window" && imageWindow["role"] as? String == "" && imageWindow["subrole"] as? String == "", "unread role and subrole leave a plain window root")
    expect(imageWindow["isModal"] as? Bool == false, "a root with unread modality and no sheets is not modal")
    expect(lookRect(imageWindow["framePoints"]) == frame, "framePoints are the capture frame")
    expect(imageWindow["scaleFactor"] as? Double == 0.5, "the scale factor is output pixels per capture point (100 / 200)")
    let metadata = imageWindow["metadata"] as? [String: Any]
    let pairing = metadata?["pairing"] as? [String: Any]
    expect(pairing?["confidence"] as? String == "low" && pairing?["score"] as? Double == -Double.greatestFiniteMagnitude && metadata?["sheetCount"] as? Int == 0, "an unpaired root reports low confidence, the minimum score and no sheets")
    let jpeg = (image["image"] as? [String: Any]).flatMap { payload -> (Data, Int?, Int?)? in
        guard let base64 = payload["jpegBase64"] as? String, let data = Data(base64Encoded: base64) else { return nil }
        return (data, payload["width"] as? Int, payload["height"] as? Int)
    }
    let source = jpeg.flatMap { CGImageSourceCreateWithData($0.0 as CFData, nil) }
    expect(source.flatMap(CGImageSourceGetType) as String? == "public.jpeg", "ImageIO reads the look image as JPEG")
    let decoded = source.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
    expect(jpeg?.1 == 100 && jpeg?.2 == 50 && decoded?.width == 100 && decoded?.height == 50, "the image is the capture downscaled to maxDimension, as JPEG")
    let readText = image["readText"] as? [String: Any]
    expect(readText?["requested"] as? String == "auto" && readText?["executed"] as? Bool == false, "readText auto does not run OCR")
    let timings = image["timings"] as? [String: Any]
    expect((timings?["captureMs"] as? Int ?? -1) >= 0 && (timings?["describeMs"] as? Int ?? -1) >= 0 && timings?["readTextMs"] as? Int == 0, "timings are whole non-negative milliseconds, with no OCR time")
    let imageOutline = image["outline"] as? [String: Any] ?? [:]
    let imageOutlineRef = imageOutline["ref"] as? String ?? ""
    expect(imageOutlineRef.hasPrefix("e") && refStore.element(for: imageOutlineRef) != nil, "the outline root is a fresh element ref the look owns")
    expect(imageOutline["truncated"] as? Bool == true && (imageOutline["children"] as? [Any])?.isEmpty == true, "a root whose children read failed is truncated, never a leaf")
    expect(lookRect(imageOutline["rect"]) == CGRect(x: 0, y: 0, width: 0, height: 0), "an unread element frame clamps into the image as an empty rect")
    let imageRecord = bridge.lookRecord(for: "look_1")
    expect(imageRecord?.windowId == 42 && imageRecord?.windowRef == rootRef && imageRecord?.windowFrame == frame, "the image look records its window and capture frame")
    expect(imageRecord?.imageWidth == 100 && imageRecord?.imageHeight == 50 && imageRecord?.hasImage == true, "the image look records the output size and its image")

    // A capture without an image still records the capture geometry.
    trace = []
    let noImage = try look(["windowId": 42, "windowRef": rootRef, "includeImage": false, "readText": "auto", "scopeRef": refStore.storeElement(root)])
    expect(trace == ["owner:42"], "a semantic look never captures, got \(trace)")
    expect(noImage["image"] == nil, "a semantic look carries no image")
    let noImageOutline = noImage["outline"] as? [String: Any]
    let scopedRef = noImageOutline?["ref"] as? String ?? ""
    expect(scopedRef.hasPrefix("e") && scopedRef != imageOutlineRef && refStore.element(for: scopedRef) != nil, "a scoped look mints its own root ref the look owns")
    let semanticRecord = bridge.lookRecord(for: "look_2")
    expect(semanticRecord?.windowFrame == .zero && semanticRecord?.imageWidth == 1 && semanticRecord?.imageHeight == 1 && semanticRecord?.hasImage == false, "a semantic look over an unread frame records a 1x1 frame-sized image space without an image")
    let semanticScale = (noImage["window"] as? [String: Any])?["scaleFactor"] as? Double ?? 0
    expect(semanticScale > 0, "an empty root frame falls back to a positive display scale")

    // A look on a base look inherits the base geometry and keeps the base's refs alive with its own.
    trace = []
    let incremental = try look(["windowRef": rootRef, "baseLookId": "look_1", "includeImage": false, "readText": "never"])
    expect(trace.isEmpty, "a semantic look without a window id resolves its owner from the AX root, got \(trace)")
    expect((incremental["window"] as? [String: Any])?["windowId"] as? Int == 0, "the reply keeps the request's missing window id")
    let incrementalRecord = bridge.lookRecord(for: "look_3")
    expect(incrementalRecord?.windowId == 42 && incrementalRecord?.windowRef == rootRef && incrementalRecord?.windowFrame == frame, "an incremental look records the base window id and frame")
    expect(incrementalRecord?.imageWidth == 100 && incrementalRecord?.imageHeight == 50 && incrementalRecord?.hasImage == true, "an incremental look records the base image space")
    let unbased = try look(["windowRef": rootRef, "baseLookId": "look_404", "includeImage": false, "readText": "never"])
    let unbasedRecord = bridge.lookRecord(for: unbased["lookId"] as? String ?? "")
    expect(unbasedRecord?.windowId == 0 && unbasedRecord?.windowFrame == .zero && unbasedRecord?.hasImage == false, "an unknown base look id is ignored")

    // look_1's refs now belong to look_3: evicting look_1 keeps them, evicting look_3 drops them.
    for _ in 5...9 { _ = try look(["windowRef": rootRef, "includeImage": false, "readText": "never"]) }
    expect(bridge.lookRecord(for: "look_1") == nil && bridge.lookRecord(for: "look_3") != nil, "the ninth look evicts only look_1")
    expect(refStore.element(for: imageOutlineRef) != nil, "a base look's refs outlive it while the incremental look is retained")
    for _ in 10...11 { _ = try look(["windowRef": rootRef, "includeImage": false, "readText": "never"]) }
    expect(bridge.lookRecord(for: "look_3") == nil, "the eleventh look evicts look_3")
    expect(refStore.element(for: imageOutlineRef) == nil, "evicting the incremental look drops the refs it took over")
    expect(refStore.elementCount == 2 + 8, "only the two direct refs and the eight retained looks' outline roots remain, got \(refStore.elementCount)")
    let visualRequest: [String: Any] = ["windowId": 42, "windowRef": rootRef, "includeImage": true, "readText": "never"]
    func checkMask(_ label: String, _ first: CGRect?, _ second: CGRect?, upperMasked: Bool, lowerMasked: Bool) throws {
        trace = []
        before = first.map { [secure: $0] } ?? [:]
        after = second.map { [secure: $0] } ?? [:]
        let reply = try look(visualRequest)
        guard let payload = reply["image"] as? [String: Any], let base64 = payload["jpegBase64"] as? String,
            let bytes = Data(base64Encoded: base64), let source = CGImageSourceCreateWithData(bytes as CFData, nil),
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            expect(false, "\(label): expected JPEG, got \(lookWithheldReason(reply) ?? "no reason")")
            return
        }
        expect(lookWithheldReason(reply) == nil, "\(label): no refusal")
        expect(trace == ["owner:42", "before", "capture:42", "after"], "\(label): both walks bracket capture")
        expect(lookBlue(image, x: 50, y: 40) == !upperMasked, "\(label): upper AX rect (top-left pixels)")
        expect(lookBlue(image, x: 250, y: 130) == !lowerMasked, "\(label): lower AX rect (top-left pixels)")
        expect(lookBlue(image, x: 350, y: 180) == true, "\(label): unrelated pixels unchanged")
    }
    try checkMask("stable field", upper, upper, upperMasked: true, lowerMasked: false)
    try checkMask("no protected fields", nil, nil, upperMasked: false, lowerMasked: false)
    try checkMask("off-window field", upper.offsetBy(dx: 500, dy: 0), upper.offsetBy(dx: 500, dy: 0), upperMasked: false, lowerMasked: false)

    func transition(_ firstSecure: CGRect?, _ firstReadable: CGRect?, _ lastSecure: CGRect?, _ lastReadable: CGRect?) throws {
        before = firstSecure.map { [secure: $0] } ?? [:]
        beforeReadable = firstReadable.map { [secure: $0] } ?? [:]
        after = lastSecure.map { [secure: $0] } ?? [:]
        afterReadable = lastReadable.map { [secure: $0] } ?? [:]
        trace = []
        var request = visualRequest
        request["readText"] = "always"
        let reply = try look(request)
        expect(lookWithheldReason(reply) == "protected_ax_identity_changed", "security transition must withhold")
        expect(reply["image"] == nil && (reply["readText"] as? [String: Any])?["executed"] as? Bool == false,
            "security transition must not emit JPEG or OCR")
        expect(!trace.contains("ocr"), "security transition must not call OCR")
        beforeReadable = [:]
        afterReadable = [:]
    }
    try transition(upper, nil, nil, lower)
    try transition(nil, lower, upper, nil)
    try transition(upper, nil, nil, upper)
    try transition(nil, nil, lower, nil)
    try transition(upper, nil, nil, nil)
    changedTree = true
    try transition(upper, nil, nil, nil)
    changedTree = false
    try checkMask("stationary protected control", upper, upper, upperMasked: true, lowerMasked: false)

    trace = []
    before = [secure: upper]
    after = [secure2: lower]
    let replaced = try look(["windowId": 42, "windowRef": rootRef, "includeImage": false, "readText": "always"])
    expect(lookWithheldReason(replaced) == "protected_ax_identity_changed", "a recreated secure handle must withhold")
    expect(replaced["image"] == nil && (replaced["readText"] as? [String: Any])?["executed"] as? Bool == false && !trace.contains("ocr"),
        "a recreated secure handle emits no pixels or OCR")

    trace = []
    before = [secure: upper, secure2: lower]
    after = [secure: upper, secure2: lower]
    let ocr = try look(["windowId": 42, "windowRef": rootRef, "includeImage": false, "readText": "always"])
    expect(checkedOCR && trace == ["owner:42", "before", "capture:42", "after", "ocr"], "OCR-only uses the same stable protected capture")
    expect(ocr["image"] == nil && (ocr["readText"] as? [String: Any])?["executed"] as? Bool == true, "OCR-only emits no JPEG")
    before = [:]
    after = [:]

    before = [:]
    after = [:]
    trace = []
    let base = try look(visualRequest)
    let baseId = base["lookId"] as? String ?? ""
    expect(bridge.lookRecord(for: baseId)?.hasImage == true, "refusal test starts from a retained image look")

    func checkWithheld(_ code: String, trace expected: [String] = ["owner:42", "before", "capture:42", "after"]) throws {
        trace = []
        var request = visualRequest
        request["readText"] = "always"
        request["baseLookId"] = baseId
        expect(bridge.lookRecord(for: baseId)?.hasImage == true, "refusal base remains retained and image-bearing")
        let reply = try look(request)
        expect(trace == expected, "\(code): wrong capture ordering \(trace)")
        expect(reply["outline"] != nil && reply["image"] == nil, "\(code): semantic outline only")
        expect(lookWithheldReason(reply) == code, "expected refusal \(code)")
        expect((reply["readText"] as? [String: Any])?["executed"] as? Bool == false, "\(code): do not OCR unconfirmed pixels")
        expect(bridge.lookRecord(for: reply["lookId"] as? String ?? "")?.hasImage == false, "\(code): no coordinate image basis")
    }
    before = [secure: upper]
    after = [secure: lower]
    try checkWithheld("protected_ax_identity_changed")
    // A bright secret at a third position, outside both endpoint rects, must never reach JPEG or OCR.
    guard let third = lookBitmap(width: 400, height: 200, secret: CGRect(x: 175, y: 85, width: 30, height: 20)) else {
        expect(false, "third-position fixture builds")
        return
    }
    capturedBitmap = third
    try checkWithheld("protected_ax_identity_changed")
    capturedBitmap = bitmap
    before = [:]
    after = [:]
    changedTree = true
    try checkWithheld("protected_ax_identity_changed")
    changedTree = false
    changedFrame = true
    try checkWithheld("protected_ax_identity_changed")
    changedFrame = false
    unreadAfter = true
    try checkWithheld("protected_ax_unconfirmed")
    unreadAfter = false
    unreadBefore = true
    try checkWithheld("protected_ax_unconfirmed", trace: ["owner:42", "before"])
    unreadBefore = false
    after = [secure: .zero]
    try checkWithheld("protected_ax_unconfirmed")

    func checkInvalidWalk(_ label: String, limit: Int = 2000, expired: Bool = false, children: [Int]?) {
        do {
            _ = try ProtectionWalk.read(root: 0, frame: frame, nodeLimit: limit, expired: { expired },
                children: { $0 == 0 ? children : [] },
                isProtected: { _ in classifyProtection { $0 == kAXRoleAttribute ? .value("AXGroup") : .absent } },
                rect: { _ in nil })
            expect(false, "\(label): the walk must fail closed")
        } catch {
            expect(error as? VisualWithheld == .unconfirmed, "\(label): must report unconfirmed protection")
        }
    }
    checkInvalidWalk("child read failure", children: nil)
    checkInvalidWalk("child cycle", children: [0])
    checkInvalidWalk("node budget", limit: 1, children: [1])
    checkInvalidWalk("time budget", expired: true, children: [])

    func classifyWalk(role: AXStringRead, subrole: AXStringRead, children: [Int]? = []) throws -> ProtectionWalk<Int> {
        try ProtectionWalk.read(root: 0, frame: frame, expired: { false }, children: { _ in children },
            isProtected: { _ in classifyProtection { $0 == kAXRoleAttribute ? role : subrole } }, rect: { _ in upper })
    }
    do {
        _ = try protectionWindowMatch(root: 2, matches: [1], cgWindowIds: [42], id: 42)
        expect(false, "a sheet absent from AXWindows must withhold")
    } catch { expect(error as? VisualWithheld == .identityChanged, "sheet is withheld as identity changed") }
    let secureWalk = try classifyWalk(role: .value("AXTextField"), subrole: .value("AXSecureTextField"))
    expect(secureWalk.protectedRects[0] == upper, "real classifier finds a secure subrole")
    expect(protectionStringRead(status: .success, value: 42) == .failed, "malformed successful AX read fails closed")
    expect(protectionStringRead(status: .cannotComplete, value: nil) == .failed, "failed AX read fails closed")
    for bad in [protectionStringRead(status: .success, value: 42), protectionStringRead(status: .cannotComplete, value: nil), .absent, .value("")] {
        do {
            _ = try classifyWalk(role: bad, subrole: .absent)
            expect(false, "unclassifiable role must fail closed")
        } catch { expect(error as? VisualWithheld == .unconfirmed, "bad role is unconfirmed") }
    }
    do {
        _ = try classifyWalk(role: .value("AXTextField"), subrole: .failed)
        expect(false, "failed subrole must fail closed")
    } catch { expect(error as? VisualWithheld == .unconfirmed, "bad subrole is unconfirmed") }
    print("macos look assertions passed")
}

/// The `x`/`y`/`w`/`h` rect a look payload carries, or nil when a field is missing.
private func lookRect(_ value: Any?) -> CGRect? {
    func number(_ field: Any?) -> Double? { (field as? CGFloat).map(Double.init) ?? field as? Double }
    guard let rect = value as? [String: Any], let x = number(rect["x"]), let y = number(rect["y"]),
        let w = number(rect["w"]), let h = number(rect["h"])
    else { return nil }
    return CGRect(x: x, y: y, width: w, height: h)
}

private func lookWithheldReason(_ reply: [String: Any]) -> String? {
    let window = reply["window"] as? [String: Any]
    return (window?["metadata"] as? [String: Any])?["visualWithheldReason"] as? String
}

/// Sample a decoded top-left pixel away from JPEG block edges.
private func lookBlue(_ image: CGImage, x: Int, y: Int) -> Bool? {
    guard let pixel = image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)) else { return nil }
    var bytes: [UInt8] = [0, 0, 0, 0]
    return bytes.withUnsafeMutableBytes { buffer in
        guard let context = CGContext(data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
            bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let red = buffer[0], green = buffer[1], blue = buffer[2]
        guard red < 20, green < 20, blue < 20 || blue > 230 else { return nil }
        return blue > 230
    }
}

private func lookBitmap(width: Int, height: Int, secret: CGRect? = nil) -> CGImage? {
    guard let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    context.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    if let secret {
        context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        context.fill(secret)
    }
    return context.makeImage()
}
