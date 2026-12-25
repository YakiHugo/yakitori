import AppKit
import ApplicationServices

extension Computer {
    func input(_ action: String, _ args: [String: Any], compareChanges: Bool = true) async throws -> [String: Any] {
        let initialTicket = snapshot?.id
        do { return try await performInput(action, args, compareChanges: compareChanges) }
        catch let failure as ComputerFailure where snapshot?.id == initialTicket {
            // performInput consumes the original ticket before any mutation.
            // After that point a failure alone cannot prove non-delivery.
            var evidence = failure.evidence
            evidence["mutation_dispatched"] = false
            evidence["effect"] = "none"
            throw ComputerFailure(failure.code, failure.message, evidence: evidence)
        }
    }

    private func performInput(_ action: String, _ args: [String: Any], compareChanges: Bool) async throws -> [String: Any] {
        let (duration, modifiers, chords) = try validateInput(action, args)
        let foreground = args["delivery"] as? String == "foreground"
        try requireIdleForeground(foreground)
        guard AXIsProcessTrusted() else {
            throw ComputerFailure("permission_required", "Enable Accessibility for Yakitori Computer in System Settings.")
        }
        guard let ticket = snapshot else {
            throw ComputerFailure("stale_snapshot", "Observe the target window before each input action.")
        }
        func validateTicket(_ id: String?, windows: [WindowIdentity]) throws {
            if id == ticket.id, ticket.scope != .screen, let anchor = ticket.windows.first,
               let launched = anchor.launched, !windows.contains(where: { $0.pid == anchor.pid && $0.windowID == anchor.windowID }),
               processLaunchDate(anchor.pid) == launched {
                _ = try applicationAXWindows(anchor.pid)
            }
            try ticket.validate(id: id, windows: windows, displays: displays())
        }
        try validateTicket(args["snapshot_id"] as? String, windows: windows())
        let target = try ticket.target(args)
        let window = target.window, element = target.element
        guard window == nil || window?.launched != nil else {
            throw ComputerFailure("process_identity_unavailable", "The target's kernel process identity is unavailable; no input was sent.")
        }
        var point = target.point
        if action == "hover", point == nil, let element, let frame = elementFrame(element),
           let window, !target.applicationUI, window.frame.contains(frame) {
            point = CGPoint(x: frame.midX, y: frame.midY)
        }
        func checkScreenTarget(in current: [WindowIdentity]) throws {
            if ticket.scope == .screen, target.element == nil, let point,
               current.first(where: { $0.layer == 0 && $0.frame.contains(point) }) != window {
                throw ComputerFailure("stale_snapshot", "The window under the screen input point changed; observe again.")
            }
        }
        if ticket.scope == .screen { try checkScreenTarget(in: windows()) }
        if ticket.scope == .screen && !foreground && !["press", "perform_action", "set_value", "select_text"].contains(action) {
            throw ComputerFailure("foreground_required", "Screen input requires delivery=foreground; use window/app scope for background input.")
        }
        let chord = action == "keys" ? nil : chords.first
        let paste = action == "paste" ? try pasteboardItem(args) : nil
        let text = args["text"] as? String
        if action == "type", text == nil { throw ComputerFailure("invalid_arguments", "type requires text.") }
        if action == "type", args["replace"] as? Bool == true, element == nil {
            throw ComputerFailure("invalid_arguments", "Replacement requires a target element so its complete selection can be confirmed before typing.")
        }
        let elementAction = ["press", "perform_action", "set_value", "select_text"].contains(action)
        if elementAction, element == nil { throw ComputerFailure("invalid_arguments", "This AX action requires an element.") }
        let buttonName = args["button"] as? String ?? "left"
        guard ["left", "right", "middle"].contains(buttonName) else { throw ComputerFailure("invalid_arguments", "Unknown mouse button.") }
        let button: CGMouseButton = buttonName == "right" ? .right : buttonName == "middle" ? .center : .left
        let downType: CGEventType = button == .right ? .rightMouseDown : button == .center ? .otherMouseDown : .leftMouseDown
        let upType: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
        let draggedType: CGEventType = button == .right ? .rightMouseDragged : button == .center ? .otherMouseDragged : .leftMouseDragged
        let clickCount = args["click_count"] as? Int ?? 1
        guard (1...3).contains(clickCount) else { throw ComputerFailure("invalid_arguments", "click_count must be 1, 2 or 3.") }
        if ["click", "scroll", "drag", "hover"].contains(action), point == nil {
            throw ComputerFailure("invalid_arguments", "This action requires screenshot coordinates x and y.")
        }
        let end = action == "drag" ? try ticket.point(x: args["to_x"] as? Double ?? -1, y: args["to_y"] as? Double ?? -1, space: args["coordinate_space"] as? String ?? "screenshot") : nil
        let dx = args["dx"] as? Int32 ?? 0
        let dy = args["dy"] as? Int32 ?? 0
        if action == "scroll", abs(Int64(dx)) > 2000 || abs(Int64(dy)) > 2000 {
            throw ComputerFailure("invalid_arguments", "Scroll deltas must be within 2000 pixels per action; observe between larger movements.")
        }
        if action == "invoke_menu", window == nil || ticket.scope == .screen {
            throw ComputerFailure("invalid_arguments", "invoke_menu requires an observed application window.")
        }
        if foreground, let window, isolation?.owns(window.pid) == true {
            throw ComputerFailure("app_concealed", "Reveal the isolated app and observe again before foreground input.")
        }
        let keyboard = ["type", "key", "keys", "paste"].contains(action)
        let screenKeyboardPID = foreground && ticket.scope == .screen && element == nil && keyboard
            ? NSWorkspace.shared.frontmostApplication?.processIdentifier : nil
        let resourcePID = window?.pid ?? screenKeyboardPID
        if let window {
            try watchInput(in: [window])
        } else if let screenKeyboardPID,
                  let focused = elementAttribute(AXUIElementCreateApplication(screenKeyboardPID), kAXFocusedWindowAttribute),
                  let id = accessibilityWindowID(focused) {
            try watchInput(in: ticket.windows.filter { $0.pid == screenKeyboardPID && $0.windowID == id })
        }
        let resourcePIDs = Set([resourcePID, hovered?.window.pid].compactMap { $0 })
        let appResources = resourcePIDs.filter { isolation?.owns($0) != true }.map { "app-\($0)" }
        let resources = try await NativeResources.acquire(appResources + (foreground ? ["foreground"] : []))
        defer { withExtendedLifetime(resources) {} }
        let currentWindows = try windows()
        try validateTicket(ticket.id, windows: currentWindows)
        try checkScreenTarget(in: currentWindows)
        if let window, !currentWindows.contains(window) {
            throw ComputerFailure("stale_snapshot", "The addressed window changed while waiting for input ownership; observe again.")
        }
        if let screenKeyboardPID, NSWorkspace.shared.frontmostApplication?.processIdentifier != screenKeyboardPID {
            throw ComputerFailure("focus_changed", "The screen keyboard target changed while waiting for input ownership.")
        }
        try Task.checkCancellation()
        // Recheck the addressed app even for a cached element or a vision-only
        // ticket. WindowServer can retain a closed window after its AX root is gone.
        let axWindows = try resourcePID.map { try applicationAXWindows($0) } ?? []
        if element != nil, !target.applicationUI, let window, try windowElement(window, in: axWindows) == nil {
            throw ComputerFailure("stale_snapshot", "The element's window is no longer accessible; observe again.")
        }
        try requireIdleForeground(foreground)
        for resourcePID in resourcePIDs {
            if isolation?.owns(resourcePID) == true { try isolation?.advanceRevision(resourcePID) }
            else { try resources.advanceRevision(resourcePID) }
        }
        // Consume before any action, including focus. A failed delivery must
        // never invite replay against the same stale element or screenshot.
        snapshot = nil
        // AppKit can deliver even window-numbered keys to its retained key
        // window. Choose a supported element-bound insertion before dispatch
        // when addressing another window; never retry keys after a write.
        var addressedText = false
        if action == "type", text?.isEmpty == false, !foreground, let element, let window,
           elementAttribute(AXUIElementCreateApplication(window.pid), kAXFocusedWindowAttribute).flatMap(accessibilityWindowID) != window.windowID,
           let owner = elementAttribute(element, kAXWindowAttribute), accessibilityWindowID(owner) == window.windowID {
            var settable = DarwinBoolean(false)
            addressedText = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
        }
        let axAction = elementAction || action == "invoke_menu" || addressedText
        let alternateHover = try updateHover(target, reveal: action == "hover")
        var backgroundRelease: CGEvent?
        defer {
            if let backgroundRelease, let window,
               processLaunchDate(window.pid) == window.launched,
               NSWorkspace.shared.frontmostApplication?.processIdentifier != window.pid {
                backgroundRelease.postToPid(window.pid)
            }
        }
        if !foreground, !axAction, !alternateHover, let window,
           NSWorkspace.shared.frontmostApplication?.processIdentifier != window.pid {
            // Directed CGEvents bypass WindowServer activation. AppKit otherwise
            // treats a background click as an inactive-window first click. Scope
            // its local activation to this action; never suppress real user focus
            // events or activate the app on the shared desktop automatically.
            let events = try [NSEvent.EventSubtype.applicationActivated, .applicationDeactivated].map { subtype -> CGEvent in
                guard let event = NSEvent.otherEvent(with: .appKitDefined, location: .zero, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(window.windowID), context: nil,
                    subtype: subtype.rawValue, data1: 0, data2: 0)?.cgEvent else {
                    throw ComputerFailure("input_failed", "macOS could not prepare directed application focus.")
                }
                return event
            }
            backgroundRelease = events[1]
            events[0].postToPid(window.pid)
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        if foreground, ticket.scope != .screen || element != nil, let window {
            guard let app = NSRunningApplication(processIdentifier: window.pid) else {
                throw ComputerFailure("window_not_found", "The target application exited.")
            }
            try requireIdleForeground(true)
            let activationError = requestApplicationActivation(app)
            try checkApplicationAccessibility(activationError, pid: window.pid)
            guard activationError == .success else {
                throw ComputerFailure("action_refused", "Application activation was refused (\(activationError.rawValue)); no input was sent.")
            }
            if let axWindow = try windowElement(window) {
                try checkApplicationAccessibility(AXUIElementPerformAction(axWindow, kAXRaiseAction as CFString), pid: window.pid)
            }
            let axApplication = AXUIElementCreateApplication(window.pid)
            // Bound the focus transition, rather than assuming every app has
            // activated after a fixed delay. This is a local OS-wait boundary.
            let deadline = ProcessInfo.processInfo.systemUptime + 1
            while true {
                try Task.checkCancellation()
                let current = try windows()
                guard current.contains(window) else {
                    throw ComputerFailure("stale_snapshot", "The target window changed while activating; observe again.")
                }
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid,
                   current.first(where: { $0.pid == window.pid })?.windowID == window.windowID,
                   current.first(where: { $0.layer == window.layer })?.windowID == window.windowID,
                   attribute(axApplication, kAXFrontmostAttribute) as? Bool == true { break }
                guard ProcessInfo.processInfo.systemUptime < deadline else {
                    throw ComputerFailure("focus_unconfirmed", "The requested window did not become frontmost; no input was sent.")
                }
                try await Task.sleep(nanoseconds: 20_000_000)
            }
        }
        let foregroundPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let foregroundWindowID: CGWindowID?
        if ticket.scope != .screen || element != nil { foregroundWindowID = window?.windowID }
        else if let foregroundPID { foregroundWindowID = focusedWindowID(foregroundPID, current: try windows(), fallbackLayer: 0) }
        else { foregroundWindowID = nil }
        try requireIdleForeground(foreground)
        func checkMenuDispatch() throws {
            try Task.checkCancellation()
            try requireUnlockedScreen(screenLocked())
            try requireIdleForeground(foreground)
        }
        var screenTargetFocused = false
        var evidence: [String: Any] = [:]
        if action == "hover", alternateHover {
            evidence["hover_route"] = "accessibility"
        } else if action == "invoke_menu" {
            guard let window, ticket.scope != .screen else { throw ComputerFailure("invalid_arguments", "invoke_menu requires an observed application window.") }
            evidence = try await invokeMenu(menuPath(args["path"]), window: window, beforeDispatch: checkMenuDispatch)
        } else if addressedText, let element, let text, let window {
            evidence = try await insertTextValue(text, element: element, replace: args["replace"] as? Bool == true) {
                try Task.checkCancellation()
                try requireUnlockedScreen(screenLocked())
                guard try windows().contains(window),
                      elementAttribute(element, kAXWindowAttribute).flatMap(accessibilityWindowID) == window.windowID else {
                    throw ComputerFailure("stale_snapshot", "The target changed during text insertion; observe before another action.")
                }
            }
        } else if axAction, let element, let window {
            evidence = try await accessibilityInput(action, args: args, element: element, pid: window.pid)
        } else {
            if ["type", "key", "keys", "paste"].contains(action) {
                if let element {
                    guard let window else { throw ComputerFailure("invalid_element", "The element has no target window.") }
                    let app = AXUIElementCreateApplication(window.pid)
                    let focusError = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    try checkApplicationAccessibility(focusError, pid: window.pid)
                    // Cross-process web providers publish focus asynchronously.
                    // Submit focus once and poll readback; never replay a click,
                    // activate the app, or send a key to discover whether it took.
                    let deadline = ProcessInfo.processInfo.systemUptime + 1
                    while true {
                        try Task.checkCancellation()
                        guard try windows().contains(window) else { throw ComputerFailure("stale_snapshot", "The target window changed during focus confirmation.") }
                        let focused = elementAttribute(app, kAXFocusedUIElementAttribute)
                        if keyboardFocusMatches(element, window: window, windowBound: !foreground) { break }
                        guard ProcessInfo.processInfo.systemUptime < deadline else {
                            throw ComputerFailure("focus_unconfirmed", "The target element did not acquire keyboard focus; no keys were sent.", evidence: [
                                "focus_set_error": focusError.rawValue, "target_role": attribute(element, kAXRoleAttribute) as? String ?? "",
                                "target_focused": attribute(element, kAXFocusedAttribute) as? Bool ?? false,
                                "focused_role": focused.flatMap { attribute($0, kAXRoleAttribute) as? String } ?? "",
                                "target_window_id": window.windowID,
                                "element_window_id": elementAttribute(element, kAXWindowAttribute).flatMap(accessibilityWindowID) ?? 0,
                                "focused_window_id": elementAttribute(app, kAXFocusedWindowAttribute).flatMap(accessibilityWindowID) ?? 0,
                            ])
                        }
                        try await Task.sleep(nanoseconds: 20_000_000)
                    }
                } else if !foreground {
                    throw ComputerFailure("focus_unconfirmed", "Background keyboard input requires a target element. A canvas may require explicit foreground delivery.")
                }
            }
            let source = CGEventSource(stateID: .privateState)
            if foreground, source == nil {
                throw ComputerFailure("input_failed", "macOS could not create the foreground action's private event source.")
            }
            source?.localEventsSuppressionInterval = 0
            let pointerFrame = try window.flatMap { try windowElement($0).flatMap(elementFrame) }
            func checkKeyboardFocus() throws {
                if keyboard, let element, let window, !keyboardFocusMatches(element, window: window, windowBound: !foreground) {
                    throw ComputerFailure("focus_changed", "Keyboard input stopped because the addressed element lost focus.")
                }
            }
            func checkpoint() throws {
                try Task.checkCancellation()
                try requireIdleForeground(foreground)
                let currentWindows = try windows()
                try checkScreenTarget(in: currentWindows)
                if let window, !currentWindows.contains(window) {
                    throw ComputerFailure("stale_snapshot", "The target moved or exited during input; observe again.")
                }
                if let display = ticket.display, !(try displays().contains(display)) {
                    throw ComputerFailure("stale_snapshot", "The display changed during input; observe again.")
                }
                if foreground {
                    // A screen click may legitimately activate its destination;
                    // keyboard/drag input must still stop if focus is taken away.
                    let expectedPID = ticket.scope == .screen && ["click", "drag"].contains(action)
                        ? window?.pid ?? foregroundPID : foregroundPID
                    let currentPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
                    if currentPID == expectedPID { screenTargetFocused = true }
                    guard currentPID == expectedPID || (ticket.scope == .screen && !screenTargetFocused && currentPID == foregroundPID) else {
                        throw ComputerFailure("focus_changed", "Foreground input stopped because another app became active.")
                    }
                    if ticket.scope != .screen || ["type", "key", "keys", "paste"].contains(action) {
                        // Drag images and other auxiliary surfaces can belong to
                        // this PID without taking focus from its document window.
                        guard foregroundPID.flatMap({ focusedWindowID($0, current: currentWindows, fallbackLayer: window?.layer ?? 0) }) == foregroundWindowID else {
                            throw ComputerFailure("focus_changed", "Foreground input stopped because another window became active.")
                        }
                    }
                }
                try checkKeyboardFocus()
            }
            func post(_ event: CGEvent) throws {
                try checkpoint()
                deliver(event, window: window, foreground: foreground)
            }
            func keyboardEvent(_ event: CGEvent) throws -> CGEvent {
                if !foreground, let window { return try windowKeyboardEvent(event, window: window) }
                return event
            }
            func mouse(_ type: CGEventType, _ point: CGPoint) throws -> CGEvent {
                guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
                    throw ComputerFailure("input_failed", "macOS could not create a mouse event.")
                }
                event.flags = chord?.flags ?? modifiers
                // A drag is one held click. Web views reject a zero-click-count
                // down even though custom AppKit mouse handlers may accept it.
                if action == "drag" { event.setIntegerValueField(.mouseEventClickState, value: 1) }
                if foreground { return event }
                guard let window else { throw ComputerFailure("window_not_found", "Background input needs an observed window.") }
                return try windowPointerEvent(event, window: window, windowFrame: pointerFrame)
            }
            func sendKey(_ code: CGKeyCode?, flags: CGEventFlags) async throws {
                try await withHeldChord(code, flags: flags, duration: duration, source: source, prepare: keyboardEvent, post: post,
                    release: { deliver($0, window: window, foreground: foreground) }, checkpoint: checkpoint) {}
            }
            func pasteContent(_ content: NSPasteboardItem) async throws {
                let pasteItem: AXUIElement?
                if !foreground, modifiers.isEmpty, duration == 0, let window {
                    pasteItem = try await runAccessibilityWork { cancellation in try pasteMenuItem(window, cancellation: cancellation) }
                } else { pasteItem = nil }
                try checkpoint()
                let expected = try await withPasteContent(content, onSkippedFormats: { evidence["clipboard_warnings"] = $0 }) { () async throws -> String? in
                    // The destination can choose among rich representations.
                    // Only a plain paste has a predictable replacement string.
                    let plain = (args["format"] as? String ?? "text") == "text"
                    let expected = try plain ? text.flatMap { try expectedTextAfterInsertion($0, element: element) } : nil
                    if let item = pasteItem {
                        guard (attribute(item, kAXMenuItemCmdCharAttribute) as? String)?.lowercased() == "v",
                              (attribute(item, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.doubleValue == 0,
                              attribute(item, kAXEnabledAttribute) as? Bool == true else {
                            throw ComputerFailure("menu_structure_changed", "The native paste command changed; no paste was issued.")
                        }
                        // As with key posting, verify focus after any clipboard
                        // work and menu lookups immediately before dispatch.
                        try checkpoint()
                        let error = AXUIElementPerformAction(item, kAXPressAction as CFString)
                        guard error == .success else { throw ComputerFailure("paste_refused", "The native paste command was refused (\(error.rawValue)); observe before retrying.") }
                        evidence["paste_route"] = "accessibility_menu"
                    } else {
                        evidence["paste_route"] = "keyboard"
                        try await sendKey(9, flags: modifiers.union(.maskCommand))
                    }
                    return expected
                }
                let receipt = try await valueDeliveryReceipt(expected: expected, element: element, matchKey: "readback_matched",
                    formattedValue: (args["expect"] as? [String: Any])?["value"] as? String)
                evidence.merge(receipt) { _, value in value }
            }
            try await withHeldChord(["click", "drag"].contains(action) ? chord?.code : nil,
                flags: ["click", "scroll", "drag"].contains(action) ? chord?.flags ?? modifiers : [],
                source: source, prepare: keyboardEvent, post: post, release: { deliver($0, window: window, foreground: foreground) }, checkpoint: checkpoint) {
                if let point, action == "hover" {
                    try post(mouse(.mouseMoved, point))
                    evidence["hover_route"] = "pointer"
                } else if let point, action == "click" {
                    for count in 1...clickCount {
                        let down = try mouse(downType, point)
                        let up = try mouse(upType, point)
                        down.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                        up.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                        try post(down)
                        do {
                            try await holdInput(duration, checkpoint: checkpoint)
                        } catch {
                            deliver(up, window: window, foreground: foreground)
                            throw error
                        }
                        deliver(up, window: window, foreground: foreground)
                        if count < clickCount { try await Task.sleep(nanoseconds: 30_000_000) }
                    }
                } else if let point, let end {
                    var up = try mouse(upType, point)
                    try post(mouse(downType, point))
                    // Always release the button, including cancellation and failure.
                    defer { deliver(up, window: window, foreground: foreground) }
                    try await holdInput(0.016, checkpoint: checkpoint)
                    for step in 1...20 {
                        let progress = Double(step) / 20
                        let next = CGPoint(x: point.x + (end.x - point.x) * progress, y: point.y + (end.y - point.y) * progress)
                        let release = try mouse(upType, next)
                        try post(mouse(draggedType, next))
                        up = release
                        try await Task.sleep(nanoseconds: UInt64(max(0.2, duration) * 1_000_000_000 / 20))
                    }
                } else if action == "scroll", let point {
                    guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
                        throw ComputerFailure("input_failed", "macOS could not create a scroll event.")
                    }
                    event.location = point
                    event.flags = modifiers
                    if foreground { try post(event) }
                    else if let window { try post(windowPointerEvent(event, window: window, windowFrame: pointerFrame)) }
                } else if let paste {
                    try await pasteContent(paste)
                } else if let chord {
                    try await sendKey(chord.code, flags: chord.flags)
                } else if action == "keys" {
                    for chord in chords { try await sendKey(chord.code, flags: chord.flags) }
                } else if let text {
                    if args["replace"] as? Bool == true, let element {
                        // Background apps can ignore CMD+A while accepting text.
                        // Confirm selection directly instead of silently appending
                        // replacement text when a shortcut was not handled.
                        guard let value = attribute(element, kAXValueAttribute) as? String else {
                            throw ComputerFailure("selection_unconfirmed", "The target does not expose text for a confirmed replacement; no replacement text was sent.")
                        }
                        try await confirmSelection(CFRange(location: 0, length: value.utf16.count), element: element)
                    }
                    let expected = try expectedTextAfterInsertion(text, element: element)
                    for (index, scalar) in text.unicodeScalars.enumerated() {
                        try Task.checkCancellation()
                        if index % 16 == 0 || scalar == "\n" || scalar == "\r" { try checkpoint() }
                        else { try requireIdleForeground(foreground); try checkKeyboardFocus() }
                        let units = Array(String(scalar).utf16)
                        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                              let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                            throw ComputerFailure("input_failed", "macOS could not create a text event.")
                        }
                        down.flags = []
                        up.flags = []
                        units.withUnsafeBufferPointer { buffer in
                            down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                            up.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                        }
                        let routedDown = try keyboardEvent(down), routedUp = try keyboardEvent(up)
                        deliver(routedDown, window: window, foreground: foreground)
                        deliver(routedUp, window: window, foreground: foreground)
                        try await Task.sleep(nanoseconds: 2_000_000)
                    }
                    evidence = try await textDeliveryReceipt(route: "unicode_events", expected: expected, element: element)
                }
            }
        }
        // Delivery/AX readback is not proof that the application committed a
        // business operation. Return that uncertainty rather than a fake success.
        evidence["effect"] = "unverified"
        evidence["delivery"] = axAction || alternateHover ? "accessibility" : foreground ? "foreground" : "background"
        return try await completeInput(evidence, args: args, ticket: ticket, compareTo: compareChanges ? ticket : nil,
            writeElement: evidence["readback"] == nil ? nil : element)
    }
}

private func focusedWindowID(_ pid: pid_t, current: [WindowIdentity], fallbackLayer: Int) -> CGWindowID? {
    if let focused = elementAttribute(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute) {
        if let id = accessibilityWindowID(focused) { return id }
        let matches = current.filter { $0.pid == pid && $0.frame == elementFrame(focused) }
        return matches.count == 1 ? matches.first?.windowID : nil
    }
    return current.first { $0.pid == pid && $0.layer == fallbackLayer }?.windowID
}

private func deliver(_ event: CGEvent, window: WindowIdentity?, foreground: Bool) {
    event.setIntegerValueField(.eventSourceUserData, value: computerInputMarker)
    if let window {
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(window.pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.windowID))
    }
    if foreground { event.post(tap: .cghidEventTap) }
    else if let window { event.postToPid(window.pid) }
}
