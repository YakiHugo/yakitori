import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

// The macOS Command Line Tools ship no XCTest/Testing runtime. Compile these
// process-failing contracts with the core sources so CI needs no full Xcode.
@main struct Contracts {
    @discardableResult static func rejects(code: String? = nil, file: StaticString = #fileID, line: UInt = #line, _ operation: () throws -> Void) -> ComputerFailure {
        do { try operation(); fatalError("Expected a ComputerFailure", file: file, line: line) }
        catch let failure as ComputerFailure {
            if let code { precondition(failure.code == code, "Expected \(code), received \(failure.code)") }
            return failure
        }
        catch { fatalError("Unexpected error: \(error)") }
    }

    static func main() async throws {
        try await verifyForegroundInput()
        try await verifyHotkeyContracts()
        try await permissionContracts()
        try await verifyClipboardAccess()
        let born = processLaunchDate(getpid())
        precondition(born != nil && born == processLaunchDate(getpid()))
        precondition(processLaunchDate(-1) == nil)
        let window = WindowIdentity(pid: 42, launched: Date(timeIntervalSince1970: 100), windowID: 7, frame: CGRect(x: -300, y: 50, width: 400, height: 200), layer: 0)
        let snapshot = Snapshot(scope: .window, frame: window.frame, windows: [window], display: nil, imageWidth: 800, imageHeight: 400, elements: [])
        let point = try snapshot.point(x: 200, y: 100)
        precondition(point == CGPoint(x: -200, y: 100))
        rejects { _ = try snapshot.point(x: 800, y: 0) }
        rejects { _ = try snapshot.point(x: 0, y: -1) }
        rejects { _ = try snapshot.point(x: .nan, y: 0) }
        try snapshot.validate(id: snapshot.id, windows: [window], displays: [])
        rejects { try snapshot.validate(id: "old", windows: [window], displays: []) }
        let relaunched = WindowIdentity(pid: 42, launched: Date(timeIntervalSince1970: 200), windowID: 7, frame: window.frame, layer: 0)
        rejects { try snapshot.validate(id: snapshot.id, windows: [relaunched], displays: []) }
        let moved = WindowIdentity(pid: 42, launched: window.launched, windowID: 7, frame: CGRect(x: 0, y: 0, width: 400, height: 200), layer: 0)
        rejects { try snapshot.validate(id: snapshot.id, windows: [moved], displays: []) }
        let stablePreview = try snapshot.validatePreview(windows: [window], displays: [])
        let movingPreview = try snapshot.validatePreview(windows: [moved], displays: [])
        precondition(stablePreview && !movingPreview)
        rejects(code: "stale_target") { _ = try snapshot.validatePreview(windows: [relaunched], displays: []) }
        rejects(code: "window_not_found") { _ = try snapshot.validatePreview(windows: [], displays: []) }
        let other = WindowIdentity(pid: 42, launched: window.launched, windowID: 8, frame: CGRect(x: 100, y: 250, width: 200, height: 200), layer: 0)
        let appSnapshot = Snapshot(scope: .app, frame: CGRect(x: -300, y: 50, width: 600, height: 400), windows: [window, other], display: nil,
            imageWidth: 1200, imageHeight: 800, elements: [])
        let appPoint = try appSnapshot.point(x: 1000, y: 600)
        precondition(appPoint == CGPoint(x: 200, y: 350))
        let pixelTarget = try appSnapshot.target(["x": 1000.0, "y": 600.0])
        precondition(pixelTarget.window == other && pixelTarget.point == CGPoint(x: 200, y: 350))
        rejects(code: "invalid_coordinates") { _ = try appSnapshot.target(["x": 900.0, "y": 200.0]) }
        rejects(code: "invalid_arguments") { _ = try appSnapshot.target(["x": 100.0]) }
        rejects(code: "invalid_arguments") { _ = try appSnapshot.target(["x": "100", "y": 100.0]) }
        rejects(code: "invalid_arguments") { _ = try appSnapshot.target(["element": 0, "x": 100.0, "y": 100.0]) }
        let owned = Snapshot(scope: .app, frame: appSnapshot.frame, windows: [window, other], display: nil,
            imageWidth: 1200, imageHeight: 800, elements: [ObservedElement(value: AXUIElementCreateApplication(42), window: other)])
        let elementTarget = try owned.target(["element": 0])
        precondition(elementTarget.window == other && elementTarget.element != nil && elementTarget.point == nil)
        rejects(code: "invalid_element") { _ = try owned.target(["element": "0"]) }
        rejects(code: "invalid_element") { _ = try owned.target(["element": 1]) }
        try appSnapshot.validate(id: appSnapshot.id, windows: [window, other], displays: [])
        let tooltip = WindowIdentity(pid: 42, launched: window.launched, windowID: 21, frame: window.frame, layer: 4)
        try appSnapshot.validate(id: appSnapshot.id, windows: [tooltip, window, other], displays: [])
        let closingAppWindow = try appSnapshot.validatePreview(windows: [window], displays: [])
        precondition(!closingAppWindow)
        rejects { try appSnapshot.validate(id: appSnapshot.id, windows: [window], displays: []) }
        rejects { try appSnapshot.validate(id: appSnapshot.id, windows: [other, window], displays: []) }
        let display = DisplayIdentity(id: 5, frame: CGRect(x: -1000, y: 0, width: 1600, height: 900))
        let screen = Snapshot(scope: .screen, frame: display.frame, windows: [window, other], display: display,
            imageWidth: 800, imageHeight: 450, elements: [])
        let screenPoint = try screen.point(x: 500, y: 200)
        precondition(screenPoint == CGPoint(x: 0, y: 400))
        let desktopTarget = try screen.target(["x": 0.0, "y": 0.0])
        precondition(desktopTarget.window == nil && desktopTarget.point == CGPoint(x: -1000, y: 0))
        try screen.validate(id: screen.id, windows: [window, other], displays: [display])
        try screen.validate(id: screen.id, windows: [tooltip, moved], displays: [display])
        let changingScreenContent = try screen.validatePreview(windows: [], displays: [display])
        precondition(changingScreenContent)
        rejects(code: "display_not_found") { _ = try screen.validatePreview(windows: [], displays: []) }
        rejects { try screen.validate(id: screen.id, windows: [window, other], displays: []) }
        let textOnly = Snapshot(scope: .window, frame: window.frame, windows: [window], display: nil, imageWidth: nil, imageHeight: nil, elements: [])
        rejects { _ = try textOnly.point(x: 0, y: 0) }
        let path = try menuPath(["File", "Open"])
        precondition(path == ["File", "Open"])
        rejects { _ = try menuPath([] as [String]) }
        rejects { _ = try menuPath([" "]) }
        rejects { _ = try menuPath([1]) }
        rejects { _ = try menuPath(Array(repeating: "Item", count: 17)) }
        let zoomBox = try zoomRegion(["x1": 100, "y1": 100, "x2": 300, "y2": 300], snapshot: snapshot)
        precondition(zoomBox == CGRect(x: -250, y: 100, width: 100, height: 100))
        let normalizedZoom = try zoomRegion(["coordinate_space": "normalized", "x1": 125, "y1": 250, "x2": 375, "y2": 750], snapshot: snapshot)
        let screenZoom = try zoomRegion(["coordinate_space": "screen", "x1": -250, "y1": 100, "x2": -150, "y2": 200], snapshot: snapshot)
        precondition(normalizedZoom == zoomBox && screenZoom == zoomBox)
        rejects { _ = try zoomRegion(["x1": true, "y1": 0, "x2": 10, "y2": 10], snapshot: snapshot) }
        rejects { _ = try zoomRegion(["x1": 0, "y1": 0, "x2": 801, "y2": 10], snapshot: snapshot) }
        rejects { _ = try zoomRegion(["x1": 1, "y1": 1, "x2": 1, "y2": 10], snapshot: snapshot) }
        rejects { _ = try zoomRegion(["x1": 0, "y1": 0, "x2": 10, "y2": 10], snapshot: textOnly) }
        try snapshotCompletenessContracts()
        inputChangeContracts()
        try observationContracts()
        try applicationContracts()
        try await advancedContracts()
        try await accessibilityCancellationContract()
        try nativeResourceCleanupContract()
        let chord = try keyChord("CMD+SHIFT+A")
        precondition(chord.0 == 0 && chord.1 == [.maskCommand, .maskShift])
        let grave = try keyChord("`"), backslash = try keyChord("\\")
        let plus = try keyChord("CMD++"), numpadPlus = try keyChord("NUMPADPLUS")
        precondition(grave.0 == 50 && grave.1.isEmpty && backslash.0 == 42 && backslash.1.isEmpty)
        precondition(plus.0 == 24 && plus.1 == [.maskCommand, .maskShift] && numpadPlus.0 == 69 && numpadPlus.1.isEmpty)
        rejects { _ = try keyChord("TYPO+A") }
        // Exercise Apple's event bridge without posting input or requesting TCC.
        // Window hit-test fields alone still produce NSEvent.windowNumber == 0.
        let source = CGEventSource(stateID: .privateState)
        let click = CGEvent(mouseEventSource: source, mouseType: .rightMouseDown,
                            mouseCursorPosition: CGPoint(x: -200, y: 100), mouseButton: .right)!
        click.flags = .maskShift
        click.setIntegerValueField(.mouseEventClickState, value: 2)
        let routedClick = try windowPointerEvent(click, window: window)
        let nativeClick = NSEvent(cgEvent: routedClick)!
        precondition(nativeClick.windowNumber == 7 && nativeClick.type == .rightMouseDown)
        precondition(nativeClick.buttonNumber == 1 && nativeClick.clickCount == 2)
        precondition(nativeClick.modifierFlags.contains(.shift) && routedClick.location == CGPoint(x: -200, y: 100))
        let parked = ParkedWindow(pid: 42, launchTime: 100, windowID: 7,
            original: CGRect(x: 140, y: 290, width: 640, height: 552), parked: CGRect(x: 1500, y: 1100, width: 640, height: 552),
            serverOriginOffset: CGPoint(x: -1, y: -1), originalSpace: 5, parkedDisplay: 6, displayServicePID: 43)
        precondition(parked.originalServerOrigin == CGPoint(x: 139, y: 289))
        precondition(parked.parkedServerOrigin == CGPoint(x: 1499, y: 1099))
        let rescued = CGRect(x: 560, y: 868, width: 640, height: 552)
        precondition(parked.matchesDisplayRescue(rescued, on: display.frame))
        precondition(!parked.matchesDisplayRescue(rescued.offsetBy(dx: -30, dy: 0), on: display.frame))
        precondition(!parked.matchesDisplayRescue(parked.original, on: display.frame))
        let scroll = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: 13, wheel2: -7, wheel3: 0)!
        scroll.location = CGPoint(x: -200, y: 100)
        let nativeScroll = NSEvent(cgEvent: try windowPointerEvent(scroll, window: window))!
        precondition(nativeScroll.windowNumber == 7 && nativeScroll.type == .scrollWheel)
        precondition(nativeScroll.hasPreciseScrollingDeltas && nativeScroll.scrollingDeltaY == 13 && nativeScroll.scrollingDeltaX == -7)
        for text in ["ASCII", "中文", "😀", "𠮷", "👩‍💻", "e\u{301}"] {
            let characters = Array(text.utf16)
            for keyDown in [true, false] {
                let keyEvent = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown)!
                characters.withUnsafeBufferPointer { keyEvent.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) }
                let routed = try windowKeyboardEvent(keyEvent, window: window)
                var length = 0
                var actual = [UniChar](repeating: 0, count: characters.count)
                actual.withUnsafeMutableBufferPointer {
                    routed.keyboardGetUnicodeString(maxStringLength: $0.count, actualStringLength: &length, unicodeString: $0.baseAddress)
                }
                precondition(length == characters.count && actual == characters)
                let addressedKey = NSEvent(cgEvent: routed)!
                precondition(addressedKey.windowNumber == 7 && addressedKey.type == (keyDown ? .keyDown : .keyUp))
                if keyDown { precondition(addressedKey.characters == text) }
            }
        }
        let (started, callback) = AsyncStream<(Result<Int, Error>) -> Void>.makeStream()
        let waiting = Task { try await nativeRequest { done in callback.yield(done) } }
        var events = started.makeAsyncIterator()
        let finish = await events.next()!
        callback.finish()
        waiting.cancel()
        do { _ = try await waiting.value; fatalError("Cancelled capture must not wait for a native callback") }
        catch is CancellationError {}
        finish(.success(42)) // A late OS callback must not resume the caller twice.
        let first: Int = try await nativeRequest { done in done(.success(7)); done(.success(9)) }
        precondition(first == 7)
        do {
            let _: Int = try await nativeRequest(timeout: 0.01) { _ in }
            fatalError("A stuck native request must time out")
        } catch let failure as ComputerFailure { precondition(failure.code == "native_timeout") }
        print("Native launch resolution, observation modes/scopes/composition, input identity and cancellation contracts passed.")
    }

    @MainActor static func advancedContracts() async throws {
        // A capture startup error can be retried once. A user stop, permission
        // denial or unrelated framework error must never restart capture.
        let capture = Computer(screenLocked: { false })
        for (domain, code, expected) in [(SCStreamError.errorDomain, -3802, 2), (SCStreamError.errorDomain, -3811, 2),
                                         (SCStreamError.errorDomain, -3817, 1), (SCStreamError.errorDomain, -3801, 1), ("other", -3811, 1)] {
            var attempts = 0
            do {
                _ = try await capture.captureFrame { done in
                    attempts += 1
                    precondition(attempts <= expected)
                    done(.failure(NSError(domain: domain, code: code)))
                }
                fatalError("A failed capture must not produce an image")
            } catch let error as NSError {
                precondition(error.code == code && attempts == expected)
            }
        }
        let range = try selectedRange(in: "a😀猫猫b", text: "猫", prefix: nil, suffix: "b", kind: .text)
        precondition(range.location == 4 && range.length == 1)
        let cursor = try selectedRange(in: "a😀猫猫b", text: "猫", prefix: "a😀", suffix: nil, kind: .cursorAfter)
        precondition(cursor.location == 4 && cursor.length == 0)
        rejects(code: "ambiguous_text") { _ = try selectedRange(in: "aaaa", text: "aa", prefix: nil, suffix: nil, kind: .text) }
        rejects { _ = try selectedRange(in: "abc", text: "", prefix: nil, suffix: nil, kind: .text) }
        rejects { _ = try AXExpectation(["exists": false]) }
        let clipped = try AXExpectation(["value": "prefix"])
        precondition(!clipped.matches(["value": "prefix", "truncated_attributes": ["value"]]))
        rejects { _ = try inputDuration(["duration": -1]) }
        rejects { _ = try inputModifiers(["unknown"]) }
        rejects { _ = try waitTimeout(["timeout": Double.infinity]) }
        let window = WindowIdentity(pid: 42, launched: nil, windowID: 9, frame: CGRect(x: -300, y: 50, width: 400, height: 200), layer: 0)
        let node = ObservedElement(value: AXUIElementCreateApplication(42), window: window)
        let before = Snapshot(scope: .window, frame: window.frame, windows: [window], display: nil, imageWidth: nil, imageHeight: nil,
            elements: [node], rows: [["element": 0, "role": "AXTextField", "value": "before"]])
        let point = try before.point(x: 500, y: 500, space: "normalized")
        precondition(point == CGPoint(x: -100, y: 150))
        let global = try before.point(x: -200, y: 100, space: "screen")
        precondition(global == CGPoint(x: -200, y: 100))
        rejects { _ = try before.point(x: 1000, y: 0, space: "normalized") }
        rejects { _ = try before.point(x: 1000, y: 0, space: "screen") }
        let after = Snapshot(scope: .window, frame: window.frame, windows: [window], display: nil, imageWidth: nil, imageHeight: nil,
            elements: [node], rows: [["element": 0, "role": "AXTextField", "value": "after"]])
        let diff = after.difference(from: before)
        precondition((diff["updated"] as! [[String: Any]]).count == 1 && (diff["added"] as! [[String: Any]]).isEmpty)
        let absent = try AXExpectation(["title": "missing", "exists": false])
        precondition(absent.satisfied(by: before))
        var partial = before; partial.incompleteRoots = true
        precondition(!absent.satisfied(by: partial))
        let computer = Computer()
        computer.lastObservation = after
        computer.snapshot = before
        let invalidPreviews: [[String: Any]] = [
            ["action": "preview", "mode": "ax", "pid": 42, "window_id": 7, "launch_time": 100],
            ["action": "preview", "pid": 42, "window_id": 7],
            ["action": "preview", "pid": 42, "window_id": 7, "launch_time": true],
            ["action": "preview", "pid": 42, "window_id": 7, "launch_time": 100, "root_element": 0]
        ]
        for args in invalidPreviews {
            do { _ = try await computer.execute(args); preconditionFailure("Invalid preview target must be refused") }
            catch let failure as ComputerFailure { precondition(failure.code == "invalid_arguments") }
            precondition(computer.snapshot?.id == before.id && computer.lastObservation?.id == after.id)
        }
        let response = try computer.query(["snapshot_id": after.id, "query": "AFTER", "limit": 1])
        let queried = response["structuredContent"] as! [String: Any]
        precondition((queried["elements"] as! [[String: Any]]).count == 1 && queried["input_available"] as? Bool == false)
        let text = (response["content"] as! [[String: Any]])[0]["text"] as! String
        precondition(text.contains("window_id: 9") && text.contains("input_available: false") && text.contains("after"))
        precondition((response["_meta"] as? [String: Bool])?["yakitori/structuredContentInText"] == true)
        rejects { _ = try computer.query(["snapshot_id": before.id]) }
        let board = NSPasteboard(name: .init("yakitori-contract-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let original = NSPasteboardItem()
        original.setString("original", forType: .string)
        original.setData(Data([1, 2, 3]), forType: .rtf)
        board.clearContents(); precondition(board.writeObjects([original]))
        let item = try pasteboardItem(["text": "**bold**", "format": "markdown"])
        precondition(item.string(forType: .string) == "bold" && item.data(forType: .rtf) != nil)
        try await withPasteContent(item, board: board) { precondition(board.string(forType: .string) == "bold") }
        precondition(board.string(forType: .string) == "original" && board.data(forType: .rtf) == Data([1, 2, 3]))
        do {
            try await withPasteContent(try pasteboardItem(["text": "ours"]), board: board) {
                board.clearContents(); board.setString("new writer", forType: .string)
            }
            preconditionFailure("Clipboard ownership loss must propagate")
        } catch let error as ComputerFailure { precondition(error.code == "clipboard_changed") }
        precondition(board.string(forType: .string) == "new writer")
        do {
            try await withPasteContent(try pasteboardItem(["text": "not requested"]), board: board) {}
            preconditionFailure("An unconsumed paste must not return success")
        } catch let error as ComputerFailure { precondition(error.code == "paste_not_consumed") }
        precondition(board.string(forType: .string) == "new writer")
        do {
            try await withPasteContent(try pasteboardItem(["text": "temporary"]), board: board) { throw CancellationError() }
            preconditionFailure("Cancellation must propagate")
        } catch is CancellationError {}
        precondition(board.string(forType: .string) == "new writer")
        rejects { _ = try pasteboardItem(["text": "<b>hi</b>", "format": "html"]) }
        let html = try pasteboardItem(["text": "<b>hi</b>", "format": "html", "plain_text": "hi"])
        precondition(html.string(forType: .html) == "<b>hi</b>" && html.string(forType: .string) == "hi")
    }

    static func observationContracts() throws {
        let defaults = try ObservationRequest(["pid": 42, "window_id": 7])
        precondition(defaults.mode == .both && defaults.scope == .window)
        for mode in ["ax", "vision", "both"] {
            _ = try ObservationRequest(["mode": mode, "scope": "app", "pid": 42])
            _ = try ObservationRequest(["mode": mode, "scope": "screen", "display_id": 5])
        }
        rejects { _ = try ObservationRequest(["scope": "app", "pid": 42, "window_id": 7]) }
        rejects { _ = try ObservationRequest(["scope": "screen", "pid": 42]) }
        rejects { _ = try ObservationRequest(["scope": "screen", "display_id": "5"]) }
        rejects { _ = try ObservationRequest(["scope": "screen", "display_id": 0]) }
        rejects { _ = try ObservationRequest(["scope": "window", "pid": 42]) }
        rejects { _ = try ObservationRequest(["scope": "app", "pid": 42, "mode": "typo"]) }
        rejects { _ = try ObservationRequest(["scope": "app", "pid": 42, "mode": 1]) }
        rejects { _ = try ObservationRequest(["scope": "typo"]) }
        let background = try ObservationCanvas(frame: CGRect(x: 0, y: 0, width: 2, height: 2), width: 2, height: 2)
        background.context.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        background.context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        let foreground = try ObservationCanvas(frame: CGRect(x: 0, y: 0, width: 2, height: 2), width: 2, height: 2)
        foreground.context.setFillColor(CGColor(red: 0, green: 1, blue: 0, alpha: 1))
        foreground.context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        let composite = try ObservationCanvas(frame: CGRect(x: -20, y: 10, width: 4, height: 4), width: 8, height: 8)
        composite.draw(try background.image(), bounds: CGRect(x: -20, y: 10, width: 4, height: 4))
        composite.draw(try foreground.image(), bounds: CGRect(x: -18, y: 10, width: 2, height: 2))
        let pixels = NSBitmapImageRep(cgImage: try composite.image())
        precondition(pixels.colorAt(x: 6, y: 1)!.greenComponent > 0.9)
        precondition(pixels.colorAt(x: 1, y: 1)!.redComponent > 0.9)
        precondition(pixels.colorAt(x: 6, y: 6)!.redComponent > 0.9)
    }

    static func applicationContracts() throws {
        let options = try ApplicationLaunchOptions(["arguments": ["literal $(not-a-shell)", "--flag"], "new_instance": true,
            "delivery": "foreground", "open_urls": ["file:///tmp/document.yakitori", "https://example.test/path"]])
        precondition(options.newInstance && options.foreground && options.arguments == ["literal $(not-a-shell)", "--flag"])
        precondition(options.urls.map(\.scheme) == ["file", "https"])
        rejects { _ = try ApplicationLaunchOptions(["arguments": "--flag"]) }
        rejects { _ = try ApplicationLaunchOptions(["arguments": ["bad\0argument"]]) }
        rejects { _ = try ApplicationLaunchOptions(["new_instance": 1]) }
        rejects { _ = try ApplicationLaunchOptions(["open_urls": ["relative/path"]]) }
        rejects { _ = try ApplicationLaunchOptions(["open_urls": ["https://example.test/\npath"]]) }
        rejects { _ = try ApplicationLaunchOptions(["delivery": "auto"]) }
        let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("yakitori-launch-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        for directory in ["one/Utilities/Editor.app", "two/Editor.app"] {
            let contents = root.appendingPathComponent(directory).appendingPathComponent("Contents")
            try FileManager.default.createDirectory(at: contents.appendingPathComponent("MacOS"), withIntermediateDirectories: true)
            try Data("#!/bin/sh\nexit 0\n".utf8).write(to: contents.appendingPathComponent("MacOS/editor"))
            let info: [String: Any] = ["CFBundleIdentifier": "test.editor", "CFBundleExecutable": "editor", "CFBundlePackageType": "APPL"]
            try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0).write(to: contents.appendingPathComponent("Info.plist"))
        }
        let first = root.appendingPathComponent("one/Utilities/Editor.app")
        precondition(applicationInputHint(bundleID: "com.apple.iphonesimulator", url: first, webHandlers: [])?.contains("Simulator") == true)
        precondition(applicationInputHint(bundleID: nil, url: first, webHandlers: [first])?.contains("browser_inspect") == true)
        precondition(applicationInputHint(bundleID: nil, url: first, webHandlers: []) == nil)
        try FileManager.default.createDirectory(at: first.appendingPathComponent("Contents/Frameworks/Electron Framework.framework"), withIntermediateDirectories: true)
        precondition(applicationInputHint(bundleID: nil, url: first, webHandlers: [])?.contains("set_value") == true)
        let found = try applicationURL(.name("editor"), roots: [root.appendingPathComponent("one")], running: [])
        precondition(found == first.standardizedFileURL)
        let direct = try applicationURL(ApplicationTarget(["app_path": first.path]), roots: [], running: [])
        precondition(direct == found)
        let running = try applicationURL(.name("Editor.app"), roots: [], running: [first, first])
        precondition(running == found)
        let byID = try applicationURL(.bundleID("test.editor"), roots: [], running: [first])
        precondition(byID == found)
        let ambiguousName = rejects(code: "app_ambiguous") { _ = try applicationURL(.name("Editor"), roots: [root], running: []) }
        precondition(ambiguousName.evidence["ambiguity"] as? String == "installation")
        let paths = (ambiguousName.evidence["candidates"] as? [[String: Any]])?.compactMap { $0["app_path"] as? String }
        precondition(paths == [first.path, root.appendingPathComponent("two/Editor.app").path])
        let ambiguousBundle = rejects(code: "app_ambiguous") {
            _ = try applicationURL(.bundleID("test.editor"), roots: [], running: [root.appendingPathComponent("two/Editor.app"), first])
        }
        precondition((ambiguousBundle.evidence["candidates"] as? [[String: Any]])?.compactMap { $0["app_path"] as? String } == paths)
        rejects(code: "app_not_found") { _ = try applicationURL(.name("Edit"), roots: [root], running: []) }
        rejects(code: "invalid_arguments") { _ = try applicationURL(.path("Editor.app"), roots: [], running: []) }
        rejects(code: "app_not_found") { _ = try applicationURL(.path(root.path), roots: [], running: []) }
        rejects { _ = try ApplicationTarget(["bundle_id": "test.editor", "app_name": "Editor"]) }
        rejects { _ = try ApplicationTarget(["app_name": ""]) }
        rejects { _ = try ApplicationTarget(["app_name": "/Applications/Editor.app"]) }
    }
}
