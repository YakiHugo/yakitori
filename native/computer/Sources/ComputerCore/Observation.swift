import AppKit
import ApplicationServices
import ScreenCaptureKit

public let screenshotDimensionLimit = 1568

func encodeScreenshot(_ image: CGImage) throws -> Data {
    guard let bytes = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.82]),
          bytes.count <= 4 * 1024 * 1024 else {
        throw ComputerFailure("capture_failed", "The screenshot could not be encoded within the native MCP reply safety boundary.")
    }
    return bytes
}

// A fixed color sample summarizes an already-captured frame. Match only
// comparable windows and treat equality as no detected visual change.
func screenshotFingerprint(_ image: CGImage) -> Data? {
    let side = 32
    let stride = side * 4
    guard let sample = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: stride,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    sample.interpolationQuality = .low
    sample.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
    guard let bytes = sample.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
    return Data((0..<(side * side)).flatMap { offset in
        let pixel = bytes + offset * 4
        return [pixel[0], pixel[1], pixel[2]]
    })
}

struct ObservationRequest {
    let mode: ObservationMode
    let scope: ObservationScope
    let pid: pid_t?
    let windowID: CGWindowID?
    let displayID: CGDirectDisplayID?

    init(_ args: [String: Any]) throws {
        guard let mode = ObservationMode(rawValue: args["mode"] as? String ?? "both"),
              let scope = ObservationScope(rawValue: args["scope"] as? String ?? "window"),
              args["mode"] == nil || args["mode"] is String,
              args["scope"] == nil || args["scope"] is String else {
            throw ComputerFailure("invalid_arguments", "mode must be ax, vision, or both; scope must be window, app, or screen.")
        }
        self.mode = mode
        self.scope = scope
        pid = (args["pid"] as? Int).flatMap { Int32(exactly: $0) }
        windowID = (args["window_id"] as? Int).flatMap { UInt32(exactly: $0) }
        displayID = (args["display_id"] as? Int).flatMap { UInt32(exactly: $0) }
        switch scope {
        case .window:
            guard let pid, pid > 0, let windowID, windowID > 0, args["display_id"] == nil else {
                throw ComputerFailure("invalid_arguments", "Window scope requires pid and window_id, without display_id.")
            }
        case .app:
            guard let pid, pid > 0, args["window_id"] == nil, args["display_id"] == nil else {
                throw ComputerFailure("invalid_arguments", "App scope requires pid, without window_id or display_id.")
            }
        case .screen:
            guard args["pid"] == nil, args["window_id"] == nil,
                  args["display_id"] == nil || (displayID != nil && displayID != 0) else {
                throw ComputerFailure("invalid_arguments", "Screen scope accepts display_id (default: main display), without pid or window_id.")
            }
        }
    }
}

func displays() throws -> [DisplayIdentity] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success else {
        throw ComputerFailure("display_list_failed", "macOS could not list displays.")
    }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else {
        throw ComputerFailure("display_list_failed", "macOS could not list displays.")
    }
    return ids.prefix(Int(count)).map { DisplayIdentity(id: $0, frame: CGDisplayBounds($0)) }
}

func frameData(_ frame: CGRect) -> [String: Double] {
    ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
}

final class ObservationCanvas {
    let context: CGContext
    let frame: CGRect

    init(frame: CGRect, width: Int, height: Int) throws {
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            throw ComputerFailure("capture_failed", "macOS could not allocate the observation image.")
        }
        self.context = context
        self.frame = frame
    }

    func draw(_ image: CGImage, bounds: CGRect) {
        let width = Double(context.width), height = Double(context.height)
        context.draw(image, in: CGRect(x: (bounds.minX - frame.minX) * Double(width) / frame.width,
            y: (frame.maxY - bounds.maxY) * Double(height) / frame.height,
            width: bounds.width * Double(width) / frame.width, height: bounds.height * Double(height) / frame.height))
    }

    func image() throws -> CGImage {
        guard let image = context.makeImage() else { throw ComputerFailure("capture_failed", "macOS did not compose the observation image.") }
        return image
    }
}

extension Computer {
    func observe(_ input: [String: Any], readOnly: Bool = false, inputBaseline: Snapshot? = nil) async throws -> [String: Any] {
        let sample = try await sampleObservation(input, readOnly: readOnly, inputBaseline: inputBaseline)
        if let changes = sample.changes {
            return ["structuredContent": sample.data, "input_changes": changes]
        }
        return try result(sample.data, screenshotJPEG: sample.jpeg)
    }

    // Polling and selector resolution need a fresh ticket but only the final
    // observation needs MCP text rendering and base64 encoding.
    func sampleObservation(_ input: [String: Any], readOnly: Bool = false, inputBaseline: Snapshot? = nil) async throws
        -> (data: [String: Any], jpeg: Data?, changes: [String: Any]?) {
        var args = input
        if readOnly {
            let allowed: Set<String> = ["action", "mode", "scope", "pid", "window_id", "display_id", "launch_time"]
            guard Set(args.keys).isSubset(of: allowed), args["mode"] == nil || args["mode"] as? String == "vision" else {
                throw ComputerFailure("invalid_arguments", "Preview accepts only a pinned vision target, without input or AX options.")
            }
            args["mode"] = "vision"
        }
        // A failed replacement observation must not leave an older input ticket usable.
        let previous = inputBaseline ?? lastObservation
        if !readOnly, inputBaseline == nil { snapshot = nil; lastObservation = nil }
        let request = try ObservationRequest(args)
        guard args["diff_only"] == nil || args["diff_only"] is Bool else {
            throw ComputerFailure("invalid_arguments", "diff_only must be a boolean.")
        }
        let diffOnly = args["diff_only"] as? Bool == true
        if diffOnly, request.mode == .vision || args["root_element"] != nil {
            throw ComputerFailure("invalid_arguments", "diff_only requires a complete target observation in ax or both mode.")
        }
        let expectedLaunch = args["launch_time"] as? Double
        if args["launch_time"] != nil || (readOnly && request.scope != .screen) {
            guard request.scope != .screen, !(args["launch_time"] is Bool), let expectedLaunch, expectedLaunch.isFinite, expectedLaunch > 0 else {
                throw ComputerFailure("invalid_arguments", "Observation launch_time must pin a positive process incarnation in window/app scope.")
            }
        }
        var subtree: ObservedElement?
        if args["root_element"] != nil {
            guard let previous, previous.id == args["snapshot_id"] as? String,
                  let index = args["root_element"] as? Int, previous.elements.indices.contains(index) else {
                throw ComputerFailure("stale_snapshot", "Subtree observation requires root_element from the previous snapshot_id.")
            }
            try previous.validate(id: previous.id, windows: windows(), displays: displays())
            subtree = previous.elements[index]
        }
        if request.mode == .ax && !AXIsProcessTrusted() {
            throw ComputerFailure("permission_required", "Enable Accessibility for AX observations. Screen Recording is not required for mode=ax.")
        }
        if request.mode != .ax && !CGPreflightScreenCaptureAccess() {
            throw ComputerFailure("permission_required", "Enable Screen Recording for vision/both observations, or use mode=ax with Accessibility.")
        }
        let currentWindows = try windows()
        let display: DisplayIdentity?
        var selected: [WindowIdentity]
        var frame: CGRect
        switch request.scope {
        case .window, .app:
            selected = currentWindows.filter { $0.pid == request.pid && (request.scope == .app || $0.windowID == request.windowID) }
            guard !selected.isEmpty else {
                if request.mode != .vision, let pid = request.pid {
                    try await runAccessibilityWork { _ in try checkMissingAXTarget(pid, expectedLaunch: expectedLaunch, mode: request.mode) }
                }
                throw ComputerFailure("window_not_found", "No matching visible windows exist on the current desktop.")
            }
            if let expectedLaunch, !selected.allSatisfy({ $0.launched?.timeIntervalSince1970 == expectedLaunch }) {
                throw ComputerFailure(readOnly ? "stale_target" : "stale_snapshot", "The requested observation process incarnation changed; list targets again.")
            }
            frame = selected.dropFirst().reduce(selected[0].frame) { $0.union($1.frame) }
            display = nil
        case .screen:
            guard let found = try displays().first(where: { $0.id == (request.displayID ?? CGMainDisplayID()) }) else {
                throw ComputerFailure("display_not_found", "List displays and provide an active display_id.")
            }
            display = found
            frame = found.frame
            // Transient system overlays (including ScreenCaptureKit's own UI)
            // must not invalidate every display capture as they appear/disappear.
            selected = currentWindows.filter { $0.layer == 0 && $0.frame.intersects(frame) }
        }
        if !readOnly {
            // A display includes unrelated apps. Wait for an addressed input
            // before attributing any of those windows to this task.
            try watchInput(in: request.scope == .screen ? [] : selected)
        }
        let revisions: [Int32: UInt64] = readOnly ? [:] : try Dictionary(uniqueKeysWithValues: Set(selected.map(\.pid)).map { ($0, try NativeResources.revision($0)) })
        var image: CGImage?
        if request.mode != .ax {
            let shareable: SCShareableContent = try await nativeRequest { done in
                SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, error in
                    if let error { done(.failure(error)) }
                    else if let content { done(.success(content)) }
                    else { done(.failure(ComputerFailure("capture_failed", "macOS returned no window content."))) }
                }
            }
            if readOnly && display == nil {
                // Compose against the capture provider's geometry, which can be
                // newer than WindowServer's initial catalog while a user drags.
                selected = selected.compactMap { target in
                    guard let source = shareable.windows.first(where: { $0.windowID == target.windowID && $0.owningApplication?.processID == target.pid }),
                          source.frame.width > 1, source.frame.height > 1 else { return nil }
                    return WindowIdentity(pid: target.pid, launched: target.launched, windowID: target.windowID, frame: source.frame, layer: target.layer)
                }
                guard let first = selected.first else { throw ComputerFailure("window_not_found", "The preview target is no longer capturable.") }
                frame = selected.dropFirst().reduce(first.frame) { $0.union($1.frame) }
            }
            let scale = min(1, Double(screenshotDimensionLimit) / max(frame.width, frame.height))
            let width = max(1, Int(frame.width * scale)), height = max(1, Int(frame.height * scale))
            if let display {
                guard let source = shareable.displays.first(where: { $0.displayID == display.id }) else {
                    throw ComputerFailure("display_not_found", "The display is no longer capturable.")
                }
                image = try await capture(SCContentFilter(display: source, excludingWindows: []), width: width, height: height)
            } else {
                // Application scope composes only its own windows, across their
                // full union frame, without accidentally including other apps.
                let canvas = try ObservationCanvas(frame: frame, width: width, height: height)
                // WindowServer lists front to back. Composite incrementally in
                // reverse order so memory does not grow with the window count.
                for target in selected.reversed() {
                    try Task.checkCancellation()
                    let source = shareable.windows.first(where: { $0.windowID == target.windowID && $0.owningApplication?.processID == target.pid })
                    if source == nil, request.mode == .both {
                        try await runAccessibilityWork { _ in
                            try checkMissingAXTarget(target.pid, expectedLaunch: target.launched?.timeIntervalSince1970, mode: request.mode)
                        }
                    }
                    guard let source, source.frame == target.frame else {
                        throw ComputerFailure("stale_snapshot", "A target window changed during capture; observe again.")
                    }
                    let layer = try await capture(SCContentFilter(desktopIndependentWindow: source),
                        width: max(1, Int(target.frame.width * scale)), height: max(1, Int(target.frame.height * scale)))
                    canvas.draw(layer, bounds: target.frame)
                }
                image = try canvas.image()
            }
        }
        try Task.checkCancellation()
        // Share the existing one-second AX observation budget across root
        // resolution and traversal, rather than multiplying it per window.
        var rows: [[String: Any]] = []
        var elements: [ObservedElement] = []
        var incompleteRoots = false
        var accessibilityError: String?
        var accessibilityErrorCode: String?
        if request.mode != .vision {
            if AXIsProcessTrusted() {
                let targets = selected
                let rootElement = subtree
                let previousProviders = accessibilityProviders
                // Bound the opportunistic post-action read more tightly than
                // a requested observation.
                let axBudget: TimeInterval = inputBaseline == nil ? 1 : 0.25
                let projection = try await runAccessibilityWork { cancellation in
                    let axDeadline = Date().addingTimeInterval(axBudget)
                    var providers = previousProviders
                    var roots: [(WindowIdentity, AXUIElement)] = []
                    var applicationRoots: [(WindowIdentity, AXUIElement)] = []
                    var rootFailure: ComputerFailure?
                    var incomplete = false
                    if let rootElement {
                        guard targets.contains(rootElement.window) else { throw ComputerFailure("invalid_arguments", "The subtree must belong to the observation target.") }
                        _ = try applicationAXWindows(rootElement.window.pid)
                        if rootElement.applicationUI { applicationRoots = [(rootElement.window, rootElement.value)] }
                        else { roots = [(rootElement.window, rootElement.value)] }
                    } else {
                        var deniedPIDs = Set<pid_t>()
                        for window in targets {
                            try cancellation.check()
                            if deniedPIDs.contains(window.pid) { continue }
                            if Date() >= axDeadline { incomplete = true; break }
                            let newlyEnabled: Bool
                            let root: AXUIElement?
                            do {
                                newlyEnabled = try prepareAccessibility(window, providers: &providers)
                                root = try windowElement(window, deadline: axDeadline)
                            } catch let failure as ComputerFailure where
                                (request.scope == .screen && failure.code == "app_control_not_allowed") ||
                                ((request.mode == .both || request.scope == .screen) && failure.evidence["ax_error"] as? Int32 == AXError.cannotComplete.rawValue) {
                                incomplete = true
                                if rootFailure?.code != "app_control_not_allowed" { rootFailure = failure }
                                if failure.code == "app_control_not_allowed" { deniedPIDs.insert(window.pid) }
                                continue
                            }
                            if let root {
                                if newlyEnabled {
                                    let warmupDeadline = min(axDeadline, Date().addingTimeInterval(0.2))
                                    while Date() < warmupDeadline {
                                        try cancellation.check()
                                        var childCount: CFIndex = 0
                                        let status = AXUIElementGetAttributeValueCount(root, kAXChildrenAttribute as CFString, &childCount)
                                        guard status == .noValue || (status == .success && childCount == 0) else { break }
                                        Thread.sleep(forTimeInterval: min(0.02, max(0, warmupDeadline.timeIntervalSinceNow)))
                                    }
                                }
                                roots.append((window, root))
                            } else { incomplete = true }
                        }
                        if request.scope == .app, let anchor = targets.first(where: { $0.layer == 0 }) ?? targets.first {
                            let app = AXUIElementCreateApplication(anchor.pid)
                            for name in [kAXMenuBarAttribute, kAXExtrasMenuBarAttribute] {
                                try cancellation.check()
                                if Date() >= axDeadline { incomplete = true; break }
                                if let root = elementAttribute(app, name) { applicationRoots.append((anchor, root)) }
                            }
                        }
                    }
                    if request.mode == .ax, roots.isEmpty, applicationRoots.isEmpty, let rootFailure { throw rootFailure }
                    let tree = try accessibilityTree(roots, applicationRoots: applicationRoots, deadline: axDeadline, cancellation: cancellation)
                    return (tree.rows, tree.elements, incomplete || tree.incompleteRoots, rootFailure?.message, rootFailure?.code, providers)
                }
                (rows, elements, incompleteRoots, accessibilityError, accessibilityErrorCode, accessibilityProviders) = projection
            } else {
                incompleteRoots = true
                accessibilityError = "Accessibility permission is unavailable; only the visual observation is available."
            }
        }
        var next = Snapshot(scope: request.scope, frame: frame, windows: selected, display: display,
            imageWidth: image?.width, imageHeight: image?.height, elements: elements,
            rows: rows, incompleteRoots: incompleteRoots, mode: request.mode, revisions: revisions, isSubtree: subtree != nil)
        if !readOnly, next.isFullWindow, let image { next.visualFingerprint = screenshotFingerprint(image) }
        try Task.checkCancellation()
        let geometryStable: Bool
        if readOnly { geometryStable = try next.validatePreview(windows: windows(), displays: displays()) }
        else { try next.validate(id: next.id, windows: windows(), displays: displays()); geometryStable = true }
        let jpeg = try image.map(encodeScreenshot)
        var data: [String: Any] = ["snapshot_id": next.id, "scope": request.scope.rawValue, "mode": request.mode.rawValue,
            "frame": frameData(frame), "windows": selected.map { ["pid": $0.pid, "window_id": $0.windowID, "launch_time": $0.launched.map { $0.timeIntervalSince1970 as Any } ?? NSNull(), "frame": frameData($0.frame)] as [String: Any] },
            "elements": rows, "tree_truncated": next.truncated, "accessibility": AXIsProcessTrusted()]
        if let accessibilityError { data["accessibility_error"] = accessibilityError }
        if let accessibilityErrorCode { data["accessibility_error_code"] = accessibilityErrorCode }
        if let pid = request.pid {
            data["pid"] = pid
            data["launch_time"] = selected.first?.launched.map { $0.timeIntervalSince1970 as Any } ?? NSNull()
        }
        if let windowID = request.windowID { data["window_id"] = windowID }
        if let display { data["display_id"] = display.id }
        if let image { data["image_width"] = image.width; data["image_height"] = image.height }
        if let inputBaseline, !next.hasWindowAX || next.windows != inputBaseline.windows {
            throw ComputerFailure("diff_unavailable", "The input window could not be compared against its previous AX snapshot.")
        }
        if diffOnly, let previous,
           request.mode != .vision, previous.mode != .vision, AXIsProcessTrusted(),
           previous.scope == next.scope, previous.windows == next.windows,
           previous.display == next.display, subtree == nil, !previous.isSubtree {
            data["diff"] = next.difference(from: previous, verifiedChangesOnly: inputBaseline != nil)
            data.removeValue(forKey: "elements")
        } else if diffOnly {
            throw ComputerFailure("diff_unavailable", "An AX diff needs a prior full observation of the same target; observe it without diff_only first.")
        }
        if let inputBaseline {
            // A receipt describes what changed without issuing new input
            // references or replacing the caller's cached observation.
            data.removeValue(forKey: "snapshot_id")
            data["input_available"] = false
            return (data, nil, next.changesSinceInput(inputBaseline, diff: data["diff"] as? [String: Any]))
        }
        if readOnly {
            data.removeValue(forKey: "snapshot_id")
            data["preview_id"] = "preview_" + UUID().uuidString
            data["input_available"] = false
            data["geometry_stable"] = geometryStable
            if geometryStable, let pointer = CGEvent(source: nil)?.location {
                data["pointer"] = ["x": pointer.x, "y": pointer.y]
            }
        } else {
            snapshot = next; lastObservation = next
            data["input_available"] = true
        }
        return (data, jpeg, nil)
    }

    func capture(_ filter: SCContentFilter, width: Int, height: Int, sourceRect: CGRect? = nil) async throws -> CGImage {
        let configuration = SCStreamConfiguration()
        configuration.width = width
        configuration.height = height
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        if let sourceRect { configuration.sourceRect = sourceRect }
        return try await captureFrame { done in
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) { image, error in
                if let error { done(.failure(error)) }
                else if let image { done(.success(image)) }
                else { done(.failure(ComputerFailure("capture_failed", "macOS returned no screenshot."))) }
            }
        }
    }

    func captureFrame(_ start: (@escaping (Result<CGImage, Error>) -> Void) -> Void) async throws -> CGImage {
        // A newly published window can fail stream startup. Retry only that
        // read, using the same filter and the remainder of the original budget.
        let deadline = ProcessInfo.processInfo.systemUptime + nativeRequestTimeout
        do { return try await nativeRequest(start: start) }
        catch let error as NSError where error.domain == SCStreamError.errorDomain &&
            [SCStreamError.Code.failedToStart.rawValue, SCStreamError.Code.internalError.rawValue].contains(error.code) {
            try Task.checkCancellation()
            try requireUnlockedScreen(screenLocked())
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            guard remaining > 0 else { throw error }
            return try await nativeRequest(timeout: remaining, start: start)
        }
    }
}
