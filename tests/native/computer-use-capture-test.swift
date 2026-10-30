// Linked only by the regression test build, never by the shipping helper.
import AppKit
import ScreenCaptureKit

@MainActor func captureRegressionTest() async throws -> [String: Any] {
    // Validate the real helper entry point before constructing any AppKit window:
    // window creation would otherwise conceal the missing startup initialization.
    guard NSApp != nil else {
        try fail("Computer Use did not initialize AppKit on the main thread before capture.")
    }
    guard #available(macOS 14.4, *) else {
        return ["skipped": true, "reason": "Consent-free current-process capture testing requires macOS 14.4+."]
    }
    let window = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 520, height: 260),
                          styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.title = "Model Loom capture regression test"
    window.contentView?.wantsLayer = true
    window.contentView?.layer?.backgroundColor = NSColor.systemBlue.cgColor
    let label = NSTextField(labelWithString: "Computer Use capture test")
    label.frame = NSRect(x: 30, y: 100, width: 440, height: 40)
    label.font = .systemFont(ofSize: 24)
    label.textColor = .white
    window.contentView?.addSubview(label)
    window.orderFrontRegardless()
    window.display()
    defer { window.close() }
    try await Task.sleep(nanoseconds: 300_000_000)
    // This API exposes only this test process's windows, without a Screen Recording
    // prompt or permission to capture other apps. Production permission checks remain.
    let content = try await SCShareableContent.currentProcess
    guard let capture = content.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else {
        try fail("The disposable test window was not available to ScreenCaptureKit.")
    }
    // Exercise the exact production filter + screenshot path from the crash report.
    let image = try await captureWindowImage(capture)
    guard image.width > 0, image.height > 0,
          let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), png.count > 1000 else {
        try fail("The test window could not be captured as PNG.")
    }
    return ["ok": true, "windowServerInitialized": true, "filterCreated": true,
            "screenshot": true, "imageWidth": image.width, "imageHeight": image.height, "pngBytes": png.count]
}
