// A small, window-scoped macOS helper. One JSON request on stdin, one response on stdout.
// No shell commands, AppleScript, arbitrary code execution or full-desktop screenshots.
import AppKit
import ApplicationServices
import ScreenCaptureKit

// A command-line @main does not create NSApplication as a GUI app would.
// ScreenCaptureKit's desktop-independent filter calls SkyLight synchronously and
// asserts if this process has not connected to WindowServer before the first await.
@MainActor func initializeWindowServer() {
    let application = NSApplication.shared
    application.setActivationPolicy(.prohibited)
    _ = CGMainDisplayID()
}

struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
func fail(_ message: String) throws -> Never { throw Failure(message) }
func string(_ data: [String: Any], _ key: String) throws -> String {
    guard let value = data[key] as? String, !value.isEmpty else { try fail("Missing \(key).") }
    return value
}
func number(_ data: [String: Any], _ key: String) throws -> Double {
    guard let value = data[key] as? NSNumber, value.doubleValue.isFinite else { try fail("Invalid \(key).") }
    return value.doubleValue
}
func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}
func axElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
func rect(_ element: AXUIElement) -> CGRect? {
    guard let p = attr(element, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
          let s = attr(element, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero, size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &origin), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}
func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX-b.minX) < 2 && abs(a.minY-b.minY) < 2 && abs(a.width-b.width) < 2 && abs(a.height-b.height) < 2
}
func frameJSON(_ frame: CGRect) -> [String: Double] {
    ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
}
func label(_ element: AXUIElement, _ key: String) -> String {
    guard let value = attr(element, key) as? String else { return "" }
    return String(value.prefix(500))
}
func actions(_ element: AXUIElement) -> [String] {
    var values: CFArray?
    guard AXUIElementCopyActionNames(element, &values) == .success else { return [] }
    return values as? [String] ?? []
}
func tree(_ root: AXUIElement, frame: CGRect) -> [[String: Any]] {
    var result: [[String: Any]] = []
    var visited = 0
    func visit(_ element: AXUIElement, path: String, depth: Int) {
        guard depth <= 12, visited < 400 else { return }
        visited += 1
        let role = label(element, kAXRoleAttribute)
        let secure = role == "AXSecureTextField" || label(element, kAXSubroleAttribute) == "AXSecureTextField"
        var item: [String: Any] = ["id": path, "role": role, "title": label(element, kAXTitleAttribute),
            "description": label(element, kAXDescriptionAttribute), "actions": actions(element)]
        if secure { item["value"] = "[secure field]" }
        else if let value = attr(element, kAXValueAttribute) {
            if let value = value as? String { item["value"] = String(value.prefix(1000)) }
            else if let value = value as? NSNumber {
                item["value"] = value
                if let low = attr(element, kAXMinValueAttribute) as? NSNumber, let high = attr(element, kAXMaxValueAttribute) as? NSNumber { item["min"] = low; item["max"] = high }
            }
        }
        if let bounds = rect(element) { item["frame"] = frameJSON(bounds.offsetBy(dx: -frame.minX, dy: -frame.minY)) }
        result.append(item)
        let children = attr(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for (index, child) in children.enumerated() { visit(child, path: "\(path)/\(index)", depth: depth+1) }
    }
    visit(root, path: "0", depth: 0)
    return result
}
func findElement(_ root: AXUIElement, path: String) throws -> AXUIElement {
    let parts = path.split(separator: "/")
    guard parts.first == "0", parts.count <= 14 else { try fail("Invalid Accessibility element.") }
    var element = root
    for part in parts.dropFirst() {
        guard let index = Int(part), index >= 0,
              let children = attr(element, kAXChildrenAttribute) as? [AXUIElement], index < children.count else {
            try fail("The Accessibility tree changed. Observe the window again.")
        }
        element = children[index]
    }
    return element
}
func requireAccessibility() throws {
    if !AXIsProcessTrusted() { try fail("Accessibility permission is missing. Enable Model Loom (or its Computer Use helper) in System Settings > Privacy & Security > Accessibility, then restart Model Loom if needed.") }
}
func requireScreen() throws {
    if !CGPreflightScreenCaptureAccess() { try fail("Screen Recording permission is missing. Enable Model Loom (or its Computer Use helper) in System Settings > Privacy & Security > Screen Recording, then restart Model Loom if needed.") }
}
@MainActor func application(_ data: [String: Any]) throws -> NSRunningApplication {
    let pidValue = try number(data, "pid")
    guard pidValue > 0, pidValue <= Double(Int32.max), pidValue.rounded() == pidValue,
          let app = NSRunningApplication(processIdentifier: pid_t(pidValue)), !app.isTerminated,
          app.bundleIdentifier == (try string(data, "bundleId")),
          app.bundleURL?.path == (try string(data, "path")),
          let launched = app.launchDate?.timeIntervalSince1970,
          abs(launched - (try number(data, "launched"))) < 0.001 else {
        try fail("The approved application has exited or changed. Open it again to renew access.")
    }
    return app
}
@available(macOS 14.0, *)
@MainActor func windows(_ app: NSRunningApplication) async throws -> [SCWindow] {
    try requireScreen()
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    return content.windows.filter { $0.owningApplication?.processID == app.processIdentifier && $0.windowLayer == 0 && $0.frame.width > 1 && $0.frame.height > 1 }
        .sorted { $0.windowID < $1.windowID }
}
func accessibleWindow(_ app: NSRunningApplication, _ window: SCWindow) throws -> AXUIElement {
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 2)
    let list = attr(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
    guard let match = list.first(where: { rect($0).map { sameFrame($0, window.frame) } ?? false }) else {
        try fail("This window does not expose an Accessibility window. Choose another visible window.")
    }
    return match
}
@available(macOS 14.0, *)
@MainActor func captureWindowImage(_ window: SCWindow) async throws -> CGImage {
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let config = SCStreamConfiguration()
    let scale = min(1.0, 1600.0 / max(window.frame.width, window.frame.height))
    config.width = max(1, Int((window.frame.width * scale).rounded()))
    config.height = max(1, Int((window.frame.height * scale).rounded()))
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}
@available(macOS 14.0, *)
@MainActor func observe(_ app: NSRunningApplication, _ windowId: UInt32?) async throws -> [String: Any] {
    try requireAccessibility()
    let list = try await windows(app)
    let summaries = list.map { ["windowId": $0.windowID, "title": $0.title ?? "", "frame": frameJSON($0.frame)] as [String: Any] }
    guard let window = windowId == nil ? list.first : list.first(where: { $0.windowID == windowId }) else {
        if windowId != nil { try fail("The selected window is no longer visible. Observe the application again.") }
        return ["windows": summaries, "message": "No visible windows. Open a window in this app and observe again."]
    }
    // A screenshot is still useful for apps without a complete Accessibility tree.
    let ax = try? accessibleWindow(app, window)
    let image = try await captureWindowImage(window)
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let png = bitmap.representation(using: .png, properties: [:]) else { try fail("Could not encode window screenshot.") }
    return ["windowId": window.windowID, "title": window.title ?? "", "windows": summaries,
        "frame": frameJSON(window.frame), "imageWidth": image.width, "imageHeight": image.height,
        "elements": ax.map { tree($0, frame: window.frame) } ?? [], "image": png.base64EncodedString()]
}
// Activation is asynchronous. AXRaise is only a request: SwiftUI and other apps
// may reject it even when LaunchServices has already made the selected window key.
@MainActor func acquireWindowFocus(activate: () async throws -> Void,
                                  requestWindow: () -> AXError,
                                  matches: () -> Bool) async throws {
    if matches() { return }
    try await activate()
    let raise = requestWindow()
    for _ in 0..<30 {
        if matches() { return }
        try await Task.sleep(nanoseconds: 50_000_000)
    }
    try fail("The selected window did not receive focus (AXRaise \(raise.rawValue)). No input was sent. Select the window manually and observe again.")
}
@MainActor func activateApplicationForFocus(_ app: NSRunningApplication) async throws {
    guard !app.isTerminated else { try fail("The approved application exited. Open it again.") }
    app.unhide()
    _ = app.activate(options: [])
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { return }
    guard let url = app.bundleURL else { try fail("The approved application has no launchable bundle.") }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    configuration.createsNewApplicationInstance = false
    configuration.addsToRecentItems = false
    let activated = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    guard activated.processIdentifier == app.processIdentifier, !app.isTerminated else {
        try fail("The application process changed during activation. Open it again to renew access.")
    }
}
@MainActor func windowHasFocus(_ app: NSRunningApplication, window: AXUIElement) -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return false }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    let focused = axElement(attr(root, kAXFocusedWindowAttribute))
        ?? axElement(attr(root, kAXFocusedUIElementAttribute)).flatMap { axElement(attr($0, kAXWindowAttribute)) }
    return focused.map { CFEqual($0, window) } ?? false
}
@MainActor func focus(_ app: NSRunningApplication, window: AXUIElement) async throws {
    try await acquireWindowFocus(activate: { try await activateApplicationForFocus(app) }, requestWindow: {
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }, matches: { windowHasFocus(app, window: window) })
}
@MainActor func verifyFocus(_ app: NSRunningApplication, window: AXUIElement) throws {
    if !windowHasFocus(app, window: window) {
        try fail("Focus changed. No further input was sent; observe the window again.")
    }
}
// The front-most ordinary on-screen window at a global point, past the overlay app's windows that are hidden
// from capture (content-protected, click-through). Other windows of that app still count as covering.
func topWindow(at position: CGPoint, skipping overlayPid: pid_t) -> CGWindowID? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for info in list {
        guard let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary), rect.contains(position) else { continue }
        // Only ordinary app windows: the Dock, menu bar and other system layers span the screen transparently.
        if (info[kCGWindowLayer as String] as? Int ?? 0) != 0 || (info[kCGWindowAlpha as String] as? Double ?? 1) == 0 { continue }
        let owner = (info[kCGWindowOwnerPID as String] as? Int).map { pid_t($0) }
        let sharing = info[kCGWindowSharingState as String] as? Int ?? 1
        if owner == overlayPid && sharing == 0 { continue }
        return (info[kCGWindowNumber as String] as? Int).map { CGWindowID($0) }
    }
    return nil
}
// Image pixels to global screen points, without checking what is under them.
func screenPoint(_ data: [String: Any], _ xy: [String: Any], window: SCWindow, keys: (String, String) = ("x", "y")) throws -> CGPoint {
    let x = try number(xy, keys.0), y = try number(xy, keys.1)
    let width = try number(data, "imageWidth"), height = try number(data, "imageHeight")
    guard width > 0, height > 0, x >= 0, y >= 0, x < width, y < height else { try fail("Coordinates are outside the window image.") }
    return CGPoint(x: window.frame.minX + x * window.frame.width / width, y: window.frame.minY + y * window.frame.height / height)
}
@MainActor func point(_ data: [String: Any], app: NSRunningApplication, window: SCWindow, ax: AXUIElement, keys: (String, String) = ("x", "y")) throws -> CGPoint {
    let position = try screenPoint(data, data, window: window, keys: keys)
    try verifyFocus(app, window: ax)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(position.x), Float(position.y), &hit) == .success,
          let hit else { try fail("Cannot verify the control at these coordinates. Observe the window again.") }
    var pid: pid_t = 0
    AXUIElementGetPid(hit, &pid)
    // Model Loom's own click-through overlays (the AI cursor, the session notice) sit above every app:
    // look past them to the window that is really under the point.
    if let overlay = data["overlayPid"] as? Int, overlay > 0, pid == pid_t(overlay) {
        guard topWindow(at: position, skipping: pid) == window.windowID else { try fail("Another window covers this point. No input was sent.") }
        return position
    }
    guard pid == app.processIdentifier else { try fail("Another application covers this point. No input was sent.") }
    let hitWindow = axElement(attr(hit, kAXWindowAttribute)) ?? hit
    guard CFEqual(hitWindow, ax) else { try fail("Another window covers this point. No input was sent.") }
    return position
}
let keyCodes: [String: CGKeyCode] = [
    "A":0,"S":1,"D":2,"F":3,"H":4,"G":5,"Z":6,"X":7,"C":8,"V":9,"B":11,"Q":12,"W":13,"E":14,"R":15,"Y":16,"T":17,
    "1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,
    "]":30,"O":31,"U":32,"[":33,"I":34,"P":35,"ENTER":36,"RETURN":36,"L":37,"J":38,"'":39,"K":40,";":41,"\\":42,",":43,"/":44,"N":45,"M":46,".":47,
    "TAB":48,"SPACE":49,"`":50,"BACKSPACE":51,"ESC":53,"ESCAPE":53,"DELETE":117,
    "HOME":115,"END":119,"PAGEUP":116,"PAGEDOWN":121,"LEFT":123,"RIGHT":124,"DOWN":125,"UP":126,
    "F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111]
func keyboard(_ key: CGKeyCode, pid: pid_t, flags: CGEventFlags = [], unicode: [UniChar]? = nil) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else { try fail("Cannot construct keyboard input.") }
    down.flags = flags; up.flags = flags
    if let unicode { unicode.withUnsafeBufferPointer { pointer in
        down.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: pointer.baseAddress)
        up.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: pointer.baseAddress)
    } }
    down.postToPid(pid); up.postToPid(pid)
}
func modifierFlags(_ data: [String: Any]) throws -> CGEventFlags {
    guard let names = data["modifiers"] as? [String] ?? (data["modifiers"] == nil ? [] : nil), names.count <= 4 else { try fail("Invalid modifiers.") }
    var flags: CGEventFlags = []
    for name in names {
        switch name {
        case "CMD": flags.insert(.maskCommand)
        case "CTRL": flags.insert(.maskControl)
        case "ALT": flags.insert(.maskAlternate)
        case "SHIFT": flags.insert(.maskShift)
        default: try fail("Modifiers must be SHIFT, CMD, CTRL or ALT.")
        }
    }
    return flags
}
// Mouse input goes to the app's process, never through the HID tap, so the user's real pointer neither moves nor
// hides; only Model Loom's AI cursor overlay shows where the agent acts. AppKit (macOS 27) drops pid-posted mouse
// events unless they carry the target window: the event is built as an NSEvent for that window, with the window
// under the pointer (fields 91/92) and the window-local point (private CGEventSetWindowLocation, looked up at run time).
let setWindowLocation = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
    .map { unsafeBitCast($0, to: (@convention(c) (CGEvent, CGPoint) -> Void).self) }
var mouseEventNumber = 0
@available(macOS 14.0, *)
func mouseEvent(_ type: NSEvent.EventType, _ position: CGPoint, window: SCWindow, button: CGMouseButton, flags: CGEventFlags, clickState: Int = 1) throws -> CGEvent {
    guard let setWindowLocation else { try fail("This macOS version cannot deliver mouse input to a window. No input was sent.") }
    let local = CGPoint(x: position.x - window.frame.minX, y: position.y - window.frame.minY)
    mouseEventNumber += 1
    let pressure: Float = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(type) ? 1 : 0
    guard let event = NSEvent.mouseEvent(with: type, location: NSPoint(x: local.x, y: window.frame.height - local.y),
            modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags.rawValue)), timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: Int(window.windowID), context: nil, eventNumber: mouseEventNumber, clickCount: clickState, pressure: pressure)?.cgEvent
    else { try fail("Cannot construct mouse input.") }
    event.location = position
    setWindowLocation(event, local)
    event.flags = flags
    event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
    event.setIntegerValueField(.mouseEventButtonNumber, value: button == .left ? 0 : button == .right ? 1 : 2)
    event.setIntegerValueField(.mouseEventSubtype, value: 3)
    event.setIntegerValueField(CGEventField(rawValue: 91)!, value: Int64(window.windowID))
    event.setIntegerValueField(CGEventField(rawValue: 92)!, value: Int64(window.windowID))
    return event
}
// The element from the latest observation, only if it is still the same control.
func observedElement(_ data: [String: Any], window ax: AXUIElement) throws -> AXUIElement {
    guard let expected = data["element"] as? [String: Any] else { try fail("Missing Accessibility element.") }
    let element = try findElement(ax, path: string(expected, "id"))
    for key in ["role", "title", "description"] {
        let attribute = key == "role" ? kAXRoleAttribute : key == "title" ? kAXTitleAttribute : kAXDescriptionAttribute
        guard label(element, attribute) == (expected[key] as? String ?? "") else { try fail("The Accessibility element changed. Observe again.") }
    }
    return element
}
@available(macOS 14.0, *)
@MainActor func act(_ data: [String: Any], action: String) async throws -> [String: Any] {
    try requireAccessibility()
    let app = try application(data)
    guard let windowId = UInt32(exactly: try number(data, "windowId")), windowId > 0 else { try fail("Invalid window ID.") }
    guard let window = try await windows(app).first(where: { $0.windowID == windowId }),
          let expected = data["frame"] as? [String: Any] else { try fail("Window changed. Observe again.") }
    let oldFrame = CGRect(x: try number(expected, "x"), y: try number(expected, "y"), width: try number(expected, "width"), height: try number(expected, "height"))
    guard sameFrame(window.frame, oldFrame) else { try fail("Window moved or resized. Observe again before acting.") }
    let ax = try accessibleWindow(app, window)
    try await focus(app, window: ax)
    guard let currentFrame = rect(ax), sameFrame(currentFrame, oldFrame) else { try fail("Window moved while focusing. Observe again.") }
    switch action {
    case "click":
        let position = try point(data, app: app, window: window, ax: ax)
        let name = data["button"] as? String ?? "left"
        let count = data["count"] as? Int ?? 1
        guard ["left", "right", "middle"].contains(name), (1...3).contains(count) else { try fail("Invalid click.") }
        let flags = try modifierFlags(data)
        let (button, downType, upType): (CGMouseButton, NSEvent.EventType, NSEvent.EventType) = name == "right" ? (.right, .rightMouseDown, .rightMouseUp)
            : name == "middle" ? (.center, .otherMouseDown, .otherMouseUp) : (.left, .leftMouseDown, .leftMouseUp)
        let pid = app.processIdentifier
        try mouseEvent(.mouseMoved, position, window: window, button: button, flags: flags).postToPid(pid)
        try await Task.sleep(nanoseconds: 20_000_000)
        for i in 1...count {
            try verifyFocus(app, window: ax)
            let down = try mouseEvent(downType, position, window: window, button: button, flags: flags, clickState: i)
            let up = try mouseEvent(upType, position, window: window, button: button, flags: flags, clickState: i)
            down.postToPid(pid); up.postToPid(pid)
        }
        try await Task.sleep(nanoseconds: 50_000_000)
    case "move":
        // Hover: the app gets a mouse move at the point; the user's real pointer stays where it is.
        let position = try point(data, app: app, window: window, ax: ax)
        try mouseEvent(.mouseMoved, position, window: window, button: .left, flags: []).postToPid(app.processIdentifier)
        try await Task.sleep(nanoseconds: 50_000_000)
    case "drag":
        // Every point is checked before the button goes down; once it is down, it is always released.
        let start = try point(data, app: app, window: window, ax: ax)
        let end = try point(data, app: app, window: window, ax: ax, keys: ("toX", "toY"))
        guard let rawVia = data["via"] as? [[String: Any]] ?? (data["via"] == nil ? [] : nil), rawVia.count <= 20 else { try fail("At most 20 via points.") }
        let stops = try rawVia.map { try screenPoint(data, $0, window: window) } + [end]
        let right = (data["button"] as? String ?? "left") == "right"
        guard ["left", "right"].contains(data["button"] as? String ?? "left") else { try fail("Invalid drag button.") }
        let flags = try modifierFlags(data)
        let button: CGMouseButton = right ? .right : .left
        let pid = app.processIdentifier
        let up = try mouseEvent(right ? .rightMouseUp : .leftMouseUp, end, window: window, button: button, flags: flags)
        try verifyFocus(app, window: ax)
        try mouseEvent(.mouseMoved, start, window: window, button: button, flags: flags).postToPid(pid)
        try await Task.sleep(nanoseconds: 30_000_000)
        try mouseEvent(right ? .rightMouseDown : .leftMouseDown, start, window: window, button: button, flags: flags).postToPid(pid)
        var failure: Error?
        do {
            var from = start
            for stop in stops {
                let steps = max(1, min(30, Int((hypot(stop.x - from.x, stop.y - from.y) / 12).rounded(.up))))
                for i in 1...steps {
                    let t = CGFloat(i) / CGFloat(steps)
                    try mouseEvent(right ? .rightMouseDragged : .leftMouseDragged, CGPoint(x: from.x + (stop.x - from.x) * t, y: from.y + (stop.y - from.y) * t), window: window, button: button, flags: flags).postToPid(pid)
                    try await Task.sleep(nanoseconds: 12_000_000)
                }
                from = stop
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        } catch { failure = error }
        up.postToPid(pid)
        try? await Task.sleep(nanoseconds: 50_000_000)
        if let failure { throw failure }
    case "type":
        let value = try string(data, "text")
        guard value.utf16.count <= 4000 else { try fail("Text is too long (4000 UTF-16 units maximum).") }
        // One key event per character: apps that handle keyDown themselves (Calculator, games)
        // read only the first character of a multi-character event.
        for (index, scalar) in value.unicodeScalars.enumerated() {
            if index % 20 == 0 { try verifyFocus(app, window: ax) }
            try keyboard(0, pid: app.processIdentifier, unicode: Array(String(scalar).utf16))
            try await Task.sleep(nanoseconds: 2_000_000)
        }
    case "key":
        guard let keys = data["keys"] as? [String], (1...5).contains(keys.count) else { try fail("Invalid key chord.") }
        var flags: CGEventFlags = [], key: CGKeyCode?
        for item in keys.map({ $0.uppercased() }) {
            switch item {
            case "CMD", "COMMAND", "META": flags.insert(.maskCommand)
            case "CTRL", "CONTROL": flags.insert(.maskControl)
            case "ALT", "OPTION": flags.insert(.maskAlternate)
            case "SHIFT": flags.insert(.maskShift)
            default:
                guard key == nil, let code = keyCodes[item] else { try fail("Use one supported key with optional CMD, CTRL, ALT or SHIFT modifiers.") }
                key = code
            }
        }
        guard let key else { try fail("A key chord must include a non-modifier key.") }
        try verifyFocus(app, window: ax); try keyboard(key, pid: app.processIdentifier, flags: flags)
    case "scroll":
        let position = try point(data, app: app, window: window, ax: ax)
        let dx = data["deltaX"] as? Int ?? 0, dy = data["deltaY"] as? Int ?? 0
        guard abs(dx) <= 2000, abs(dy) <= 2000 else { try fail("Scroll delta is too large.") }
        guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: position, mouseButton: .left),
              let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0) else { try fail("Cannot construct scroll input.") }
        move.postToPid(app.processIdentifier); scroll.location = position; scroll.postToPid(app.processIdentifier)
    case "press":
        let element = try observedElement(data, window: ax)
        try verifyFocus(app, window: ax)
        guard actions(element).contains(kAXPressAction), AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else { try fail("This element could not be pressed. Observe again.") }
    case "adjust":
        let element = try observedElement(data, window: ax)
        if let value = data["value"] as? NSNumber, value.doubleValue.isFinite {
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { try fail("This element's value cannot be set directly. Use step increment/decrement instead.") }
            try verifyFocus(app, window: ax)
            guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value) == .success else { try fail("The application refused this value. Observe again.") }
        } else {
            let name = (data["step"] as? String) == "decrement" ? kAXDecrementAction : kAXIncrementAction
            let count = data["count"] as? Int ?? 1
            guard ["increment", "decrement"].contains(data["step"] as? String ?? ""), (1...50).contains(count) else { try fail("Pass step increment or decrement with count 1–50, or a numeric value.") }
            guard actions(element).contains(name) else { try fail("This element does not support \(name). Observe again.") }
            for _ in 0..<count {
                try verifyFocus(app, window: ax)
                guard AXUIElementPerformAction(element, name as CFString) == .success else { try fail("The application refused \(name). Observe again.") }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
        }
    default: try fail("Unknown action.")
    }
    // A batch step before the last one: give the app a moment, then the next input; only the last step observes.
    if data["observe"] as? Bool == false { try await Task.sleep(nanoseconds: 50_000_000); return ["actionCompleted": true] }
    // Observation failure after input must never be mistaken for an action that did not execute.
    try await Task.sleep(nanoseconds: 100_000_000)
    do { return try await observe(app, windowId) }
    catch { return ["actionCompleted": true, "message": "Input was sent, but the window could not be observed: \(error.localizedDescription). Call computer_observe; do not repeat input blindly."] }
}
@main struct ComputerUse {
    // AppKit updates NSRunningApplication/NSWorkspace focus state on its main run
    // loop. Swift's async-main dispatch loop alone does not service those updates.
    @MainActor static func main() {
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            guard input.count <= 100_000, let data = try JSONSerialization.jsonObject(with: input) as? [String: Any] else { try fail("Invalid request.") }
            let action = try string(data, "action")
            initializeWindowServer()
            Task { @MainActor in
                do {
                    #if COMPUTER_USE_CAPTURE_TEST
                    let result = try await captureRegressionTest()
                    #elseif COMPUTER_USE_FOCUS_TEST
                    let result = try await focusRegressionTest()
                    #else
                    let result = try await handle(data, action: action)
                    #endif
                    output(result)
                    exit(0)
                } catch { output(["error": error.localizedDescription]); exit(1) }
            }
            NSApplication.shared.run()
        } catch { output(["error": error.localizedDescription]); exit(1) }
    }
    static func output(_ result: [String: Any]) {
        if let encoded = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(encoded)
        }
    }
    @MainActor static func handle(_ data: [String: Any], action: String) async throws -> [String: Any] {
        if action == "status" || action == "request_permissions" {
            if action == "request_permissions" {
                let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(options)
                _ = CGRequestScreenCaptureAccess()
            }
            return ["supported": ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: 14, minorVersion: 0, patchVersion: 0)),
                "accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(),
                "foregroundOnly": true, "message": "Enable Accessibility and Screen Recording for Model Loom (or its Computer Use helper) in System Settings > Privacy & Security. Restart Model Loom after changing access if needed. Stop: ⌘⇧Esc or the chat Stop button."]
        }
        if action == "apps" {
            return ["apps": NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
                .map { ["name": $0.localizedName ?? "", "bundleId": $0.bundleIdentifier!, "pid": $0.processIdentifier] as [String: Any] }.sorted { ($0["name"] as! String) < ($1["name"] as! String) }]
        }
        if action == "resolve" || action == "open" {
            let bundleId = try string(data, "bundleId")
            guard !bundleId.hasPrefix("dev.modelloom."), let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId),
                  let bundle = Bundle(url: url), bundle.bundleIdentifier == bundleId else { try fail("Installed application not found, or Model Loom cannot control itself.") }
            if action == "resolve" {
                return ["bundleId": bundleId, "path": url.path, "name": bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? bundle.object(forInfoDictionaryKey: "CFBundleName") as? String ?? url.deletingPathExtension().lastPathComponent,
                    "pid": NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first?.processIdentifier ?? 0]
            }
            guard url.path == (try string(data, "path")) else { try fail("Application path changed. Request access again.") }
            try requireAccessibility(); try requireScreen()
            let configuration = NSWorkspace.OpenConfiguration(); configuration.activates = true
            let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
            guard let launch = app.launchDate else { try fail("Cannot identify application launch time.") }
            return ["pid": app.processIdentifier, "launched": launch.timeIntervalSince1970]
        }
        guard #available(macOS 14.0, *) else { try fail("Computer Use requires macOS 14 or newer.") }
        if action == "observe" {
            let app = try application(data)
            let windowId = (data["windowId"] as? NSNumber)?.uint32Value
            return try await observe(app, windowId)
        }
        return try await act(data, action: action)
    }
}
