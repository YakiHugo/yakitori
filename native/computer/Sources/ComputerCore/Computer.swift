import AppKit
import ApplicationServices
import Darwin

func sessionScreenLocked(_ session: CFDictionary? = CGSessionCopyCurrentDictionary()) -> Bool? {
    guard let session else { return nil }
    // WindowServer omits the lock flag on an ordinary unlocked desktop.
    guard let flag = (session as NSDictionary)["CGSSessionScreenIsLocked"] else { return false }
    return flag as? Bool
}

func requireUnlockedScreen(_ locked: Bool?) throws {
    if locked == true {
        throw ComputerFailure("screen_locked", "The macOS session is locked. Unlock it before observing or controlling the desktop.")
    }
}

@MainActor public final class Computer {
    var snapshot: Snapshot?
    var lastObservation: Snapshot?
    let windowInput = WindowInputMonitor()
    public var onWindowInput: (() -> Void)?
    public var onPreviewTarget: (([String: Any]) -> Void)?
    public var yielded: Bool { windowInput.yielded }
    private var needsWindowReview = false
    var isolation: IsolationSession?
    var hovered: HoveredAlternate?
    var accessibilityProviders: [Int32: Date] = [:]

    let screenLocked: () -> Bool?
    let hardwareIdleSeconds: () -> TimeInterval

    public convenience init() {
        self.init(screenLocked: { sessionScreenLocked() })
    }

    init(screenLocked: @escaping () -> Bool?, hardwareIdleSeconds: @escaping () -> TimeInterval = hardwareInputIdleSeconds) {
        self.screenLocked = screenLocked
        self.hardwareIdleSeconds = hardwareIdleSeconds
    }

    public func reset(releaseDisplay: Bool = false) async throws {
        if yielded { needsWindowReview = true }
        windowInput.reset()
        snapshot = nil; lastObservation = nil
        // Keep live provider requests across turns: reissuing can restart a
        // Chromium debounce before its tree has appeared. Prune dead identities.
        accessibilityProviders = accessibilityProviders.filter { processLaunchDate($0.key) == $0.value }
        try await isolation?.reveal()
        if let hovered {
            let resource = try await NativeResources.acquire(["app-\(hovered.window.pid)"])
            defer { withExtendedLifetime(resource) {} }
            try resource.advanceRevision(hovered.window.pid)
            _ = try updateHover(nil, reveal: false)
        }
        // Keep an empty display lease for this MCP connection. Rapid turns must
        // not repeatedly tear down/recreate the host's display arrangement.
        if releaseDisplay { isolation = nil }
    }

    public func execute(_ args: [String: Any]) async throws -> [String: Any] {
        try Task.checkCancellation()
        guard !yielded else {
            throw ComputerFailure("user_input_active", "The user is operating the target window. Stop this turn and wait for the user to continue.")
        }
        guard let action = args["action"] as? String else {
            throw ComputerFailure("invalid_arguments", "An action is required.")
        }
        let locked = screenLocked()
        let isolationRecovery = action == "isolation" && ["status", "reveal"].contains(args["isolation_action"] as? String ?? "")
        if action != "status" && !isolationRecovery { try requireUnlockedScreen(locked) }
        switch action {
        case "status", "permissions":
            if action == "permissions" {
                AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
                CGRequestScreenCaptureAccess()
            }
            let point = CGEvent(source: nil)?.location
            return try result(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "process_id": getpid(),
                "screenLocked": locked.map { $0 as Any } ?? NSNull(),
                "frontmost_pid": NSWorkspace.shared.frontmostApplication.map { $0.processIdentifier as Any } ?? NSNull(),
                "pointer": point.map { ["x": $0.x, "y": $0.y] as Any } ?? NSNull()])
        case "list":
            // Titles are optional display metadata, never part of an input
            // identity. macOS can omit them when screen access is unavailable.
            let titleRows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
            let titles = titleRows.reduce(into: [UInt32: String]()) { titles, row in
                if let id = row[kCGWindowNumber as String] as? UInt32, let title = row[kCGWindowName as String] as? String { titles[id] = title }
            }
            let webHandlers = Set(NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.com")!)
                .map { $0.resolvingSymlinksInPath().standardizedFileURL })
            let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }.map { app in
                let instance = ApplicationInstance(app)
                var data = instance.data
                if let hint = applicationInputHint(bundleID: instance.bundleID, url: instance.url, webHandlers: webHandlers) {
                    data["input_hint"] = hint
                }
                return data
            }
            return try result(["apps": apps, "windows": try windows(includeHidden: args["include_hidden"] as? Bool == true).map { window in
                ["pid": window.pid, "window_id": window.windowID, "title": titles[window.windowID] ?? "", "frame": frameData(window.frame), "launch_time": window.launched.map { $0.timeIntervalSince1970 as Any } ?? NSNull()] as [String: Any]
            }, "displays": try displays().map { ["display_id": $0.id, "frame": frameData($0.frame), "main": $0.id == CGMainDisplayID()] as [String: Any] }])
        case "launch":
            onPreviewTarget?([:])
            return try await launch(args)
        case "clipboard":
            return try await clipboardAccess(args, screenLocked: screenLocked)
        case "observe", "wait_for", "wait_for_change":
            let observation = action == "observe" ? try await observe(args) : try await wait(args, change: action == "wait_for_change")
            needsWindowReview = false
            return observation
        case "preview":
            return try await observe(args, readOnly: true)
        case "query": return try query(args)
        case "zoom": return try await zoom(args)
        case "window": return try await manageWindow(args)
        case "isolation": return try await isolate(args)
        case "sequence":
            // Unlike single inputs, batches can mint their own tickets. After
            // yielding, the caller must see the new state before planning one.
            guard !needsWindowReview else {
                throw ComputerFailure("stale_snapshot", "The user operated this window. Observe it again and skip completed steps before sending a sequence.")
            }
            return try await sequence(args)
        case "click", "press", "type", "key", "keys", "scroll", "drag", "paste", "set_value", "select_text", "perform_action", "hover", "invoke_menu":
            return try await input(action, args)
        default:
            throw ComputerFailure("invalid_arguments", "Unknown computer action: \(action).")
        }
    }

    func result(_ payload: [String: Any], screenshotJPEG: Data? = nil, observationBodyLimit: Int? = nil) throws -> [String: Any] {
        var data = payload
        let text: String
        let compactAX: Bool
        if let observation = try renderObservationText(&data) {
            text = observation
            compactAX = data["mode"] as? String != "vision"
        } else if var nested = data["observation"] as? [String: Any],
                  let observation = try renderObservationText(&nested, bodyLimit: observationBodyLimit) {
            compactAX = nested["mode"] as? String != "vision"
            data.removeValue(forKey: "observation")
            text = observation + "\n" + String(decoding: try JSONSerialization.data(withJSONObject: data, options: [.sortedKeys]), as: UTF8.self)
            data["observation"] = nested
        } else {
            compactAX = false
            text = String(decoding: try JSONSerialization.data(withJSONObject: data, options: [.sortedKeys]), as: UTF8.self)
        }
        var content: [[String: Any]] = [["type": "text", "text": text]]
        if let screenshotJPEG { content.append(["type": "image", "mimeType": "image/jpeg", "data": screenshotJPEG.base64EncodedString()]) }
        var result: [String: Any] = ["content": content, "structuredContent": data]
        if compactAX { result["_meta"] = ["yakitori/structuredContentInText": true] }
        return result
    }

    func windows(includeHidden: Bool = false) throws -> [WindowIdentity] {
        try requireUnlockedScreen(screenLocked())
        guard let rows = CGWindowListCopyWindowInfo(includeHidden ? .optionAll : .optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else {
            throw ComputerFailure("window_list_failed", "macOS could not list windows.")
        }
        return rows.compactMap { row in
            guard let pid = row[kCGWindowOwnerPID as String] as? Int32,
                  let id = row[kCGWindowNumber as String] as? UInt32,
                  let layer = row[kCGWindowLayer as String] as? Int, layer >= 0,
                  let bounds = row[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  frame.width > 1, frame.height > 1 else { return nil }
            return WindowIdentity(pid: pid, launched: processLaunchDate(pid), windowID: id, frame: frame, layer: layer)
        }
    }
}
