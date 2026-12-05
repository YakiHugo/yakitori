import AppKit

func checkApplicationAccessibility(_ error: AXError, pid: pid_t, trusted: @autoclosure () -> Bool = AXIsProcessTrusted()) throws {
    guard error == .apiDisabled else { return }
    let evidence: [String: Any] = ["pid": pid, "ax_error": error.rawValue]
    if trusted() {
        throw ComputerFailure("app_control_not_allowed", "macOS denied Accessibility access to application \(pid). If per-app controls are available, review Yakitori Computer's permission for the target under Privacy & Security > System & App Protection Override.", evidence: evidence)
    }
    throw ComputerFailure("permission_required", "Enable Accessibility for Yakitori Computer in Privacy & Security.", evidence: evidence)
}

func applicationAXWindows(_ pid: pid_t,
    copyAttribute: (AXUIElement, CFString, UnsafeMutablePointer<CFTypeRef?>) -> AXError = AXUIElementCopyAttributeValue,
    trusted: () -> Bool = AXIsProcessTrusted
) throws -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    var value: CFTypeRef?
    let error = copyAttribute(app, kAXWindowsAttribute as CFString, &value)
    try checkApplicationAccessibility(error, pid: pid, trusted: trusted())
    return error == .success ? value as? [AXUIElement] ?? [] : []
}

// A missing WindowServer/ScreenCaptureKit row can also accompany a target
// permission denial. Probe the same live process before declaring it gone.
func checkMissingAXTarget(_ pid: pid_t, expectedLaunch: Double?, mode: ObservationMode,
    probe: (pid_t) throws -> Void = { pid in
        if AXIsProcessTrusted() { _ = try applicationAXWindows(pid) }
    }
) throws {
    guard mode != .vision, let launched = processLaunchDate(pid) else { return }
    guard expectedLaunch == nil || expectedLaunch == launched.timeIntervalSince1970 else {
        throw ComputerFailure("stale_snapshot", "The requested observation process incarnation changed; list targets again.")
    }
    try probe(pid)
}

func prepareAccessibility(_ window: WindowIdentity, providers: inout [Int32: Date]) throws -> Bool {
    if let launched = window.launched, providers[window.pid] == launched { return false }
    let app = AXUIElementCreateApplication(window.pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    // Chromium lazily builds its web AX tree when an assistive client opts
    // in. These provider flags request exposure, not application focus or
    // business input; unsupported flags leave ordinary AppKit AX intact.
    var error = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    if error == .attributeUnsupported || error == .notImplemented {
        error = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }
    if error == .attributeUnsupported || error == .notImplemented { return false }
    guard error == .success else {
        try checkApplicationAccessibility(error, pid: window.pid)
        throw ComputerFailure("accessibility_unavailable",
            "The application could not enable its accessibility provider (\(error.rawValue)); no input was sent.",
            evidence: ["ax_error": error.rawValue])
    }
    if let launched = window.launched { providers[window.pid] = launched }
    return true
}
