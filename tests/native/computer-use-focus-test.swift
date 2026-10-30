// Linked only by the native focus regression test; no input is sent to other apps.
import AppKit
import ApplicationServices

@MainActor func focusRegressionTest() async throws -> [String: Any] {
    var activationCalls = 0
    var raiseCalls = 0
    // Already-focused windows do not need AXRaise (which some apps don't support).
    try await acquireWindowFocus(activate: { activationCalls += 1 }, requestWindow: {
        raiseCalls += 1; return .actionUnsupported
    }, matches: { true })
    guard activationCalls == 0, raiseCalls == 0 else { try fail("An already focused window was unnecessarily reactivated.") }
    var polls = 0
    try await acquireWindowFocus(activate: { activationCalls += 1 }, requestWindow: {
        raiseCalls += 1; return .actionUnsupported
    }, matches: { polls += 1; return polls >= 4 })
    guard activationCalls == 1, raiseCalls == 1, polls >= 4 else { try fail("Unsupported AXRaise blocked an asynchronously focused window.") }
    var wrongWindowBlocked = false
    do {
        try await acquireWindowFocus(activate: {}, requestWindow: { .success }, matches: { false })
    } catch { wrongWindowBlocked = true }
    guard wrongWindowBlocked else { try fail("A successful AXRaise incorrectly granted input to a window without focus.") }
    // Real Calculator activation uses the exact production LaunchServices path.
    // It does not require Accessibility/Screen Recording access or enter arithmetic.
    let previous = NSWorkspace.shared.frontmostApplication
    let wasRunning = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.calculator").first
    let calculator: NSRunningApplication
    if let existing = wasRunning { calculator = existing }
    else {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.calculator") else {
            try fail("Calculator is not installed.")
        }
        calculator = try await NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
    }
    defer { _ = previous?.activate(options: []) }
    _ = calculator.hide()
    try await Task.sleep(nanoseconds: 200_000_000)
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier != calculator.processIdentifier else {
        try fail("Could not put Calculator in the background for the activation regression test.")
    }
    try await activateApplicationForFocus(calculator)
    for _ in 0..<30 {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == calculator.processIdentifier {
            return ["ok": true, "alreadyFocusedWindow": true, "unsupportedRaiseAcceptedAfterFocus": true,
                    "wrongWindowBlocked": true, "calculatorActivatedFromBackground": true]
        }
        try await Task.sleep(nanoseconds: 50_000_000)
    }
    try fail("Calculator did not become the active app using the production activation path.")
}
