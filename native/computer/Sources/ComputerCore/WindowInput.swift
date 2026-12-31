import AppKit
import ApplicationServices

// AppKit can replace the private event source while encoding window-directed
// events. Other helper processes may still have an observation of this window.
let computerInputMarker: Int64 = 0x59414B49544F5249 // YAKITORI

// One helper serves one turn at a time. Keep watching its addressed window
// between calls, even after an input consumes the current observation ticket.
@MainActor final class WindowInputMonitor {
    typealias Listener = (_ pid: pid_t, _ window: CGWindowID?, _ timestamp: TimeInterval) -> Void
    private var stop: (() -> Void)?
    private var targets: [WindowIdentity] = []
    private var since: TimeInterval = 0
    private(set) var yielded = false
    var subscribe: (@escaping Listener) -> (() -> Void)? = listen

    func reset() {
        stop?()
        stop = nil
        targets = []
        yielded = false
    }

    func watch(_ windows: [WindowIdentity], onInput: @escaping () -> Void) throws {
        guard !yielded else { return }
        let current = windows.filter { $0.launched != nil }
        if current.isEmpty { reset(); return }
        if targets != current {
            targets = current
            since = ProcessInfo.processInfo.systemUptime
        }
        guard stop == nil else { return }
        stop = subscribe { [weak self] pid, id, time in
            guard let self, !self.yielded, time >= self.since else { return }
            let windowID: CGWindowID
            if let id { windowID = id }
            else {
                // Some global key events omit the receiving window. Only
                // query focus when this app is actually one of our targets.
                guard self.targets.contains(where: { $0.pid == pid }),
                      let focused = elementAttribute(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute),
                      let focusedID = accessibilityWindowID(focused) else { return }
                windowID = focusedID
            }
            guard self.targets.contains(where: { target in
                target.windowID == windowID && (pid <= 0 || pid == target.pid) &&
                    processLaunchDate(target.pid) == target.launched
            }) else { return }
            self.yielded = true
            onInput()
        }
        guard stop != nil else {
            throw ComputerFailure("permission_required", "Unable to monitor user interaction with the target window. Check Accessibility access for Yakitori Computer.")
        }
    }

    private static func listen(_ send: @escaping Listener) -> (() -> Void)? {
        // AppKit delivers these passive notifications on the main thread.
        // Only inspect event routing metadata. Never read keys or characters.
        guard let token = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown],
            handler: { event in MainActor.assumeIsolated { route(event, send: send) } }
        ) else { return nil }
        return { NSEvent.removeMonitor(token) }
    }

    private static func route(_ event: NSEvent, send: Listener) {
        guard let cg = event.cgEvent,
              cg.getIntegerValueField(.eventSourceUserData) != computerInputMarker,
              cg.getIntegerValueField(.eventSourceUnixProcessID) != getpid(),
              cg.getIntegerValueField(.eventSourceStateID) != CGEventSourceStateID.privateState.rawValue else { return }
        let pid = pid_t(exactly: cg.getIntegerValueField(.eventTargetUnixProcessID)) ?? 0
        var id = CGWindowID(exactly: event.windowNumber) ?? 0
        if event.type == .keyDown {
            guard let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
                  pid <= 0 || pid == front else { return }
            send(front, id == 0 ? nil : id, event.timestamp)
            return
        } else if id == 0 {
            id = CGWindowID(exactly: cg.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)) ?? 0
            if id == 0 {
                id = CGWindowID(exactly: NSWindow.windowNumber(at: event.locationInWindow, belowWindowWithWindowNumber: 0)) ?? 0
            }
        }
        send(pid, id, event.timestamp)
    }
}

extension Computer {
    func watchInput(in windows: [WindowIdentity]) throws {
        guard let onWindowInput else { return }
        try windowInput.watch(windows) { [weak self] in
            self?.snapshot = nil
            self?.lastObservation = nil
            onWindowInput()
        }
        // A display or a set of app windows cannot identify a single safe
        // picture. Explicitly clear the last target in that case.
        guard let onPreviewTarget else { return }
        guard windows.count == 1, let window = windows.first, let launched = window.launched else {
            onPreviewTarget([:])
            return
        }
        onPreviewTarget([
            "target": ["scope": "window", "pid": window.pid, "windowId": window.windowID,
                       "launchTime": launched.timeIntervalSince1970] as [String: Any],
            "app": NSRunningApplication(processIdentifier: window.pid)?.localizedName ?? "",
        ])
    }
}
