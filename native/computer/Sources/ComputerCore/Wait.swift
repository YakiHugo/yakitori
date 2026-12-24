import AppKit
import ApplicationServices
import CryptoKit

// Notifications registered on the application can come from any of its
// windows. Classify by the sender, without synchronous AX calls in the callback.
struct AXChangeSources {
    private let window: WindowIdentity?
    private var elements: Set<AXUIElement>

    init(_ snapshot: Snapshot) {
        window = snapshot.scope == .window ? snapshot.windows.first : nil
        elements = snapshot.scope == .window ? Set(snapshot.elements.map(\.value)) : []
    }

    func accepts(_ sender: AXUIElement) -> Bool {
        window == nil || elements.contains(sender)
    }

    mutating func subscriptions(app: AXUIElement, windows: [AXUIElement], focused: AXUIElement?,
                                windowID: (AXUIElement) -> CGWindowID? = accessibilityWindowID) -> [AXUIElement] {
        guard let window else { return [app] + windows + (focused.map { [$0] } ?? []) }
        // An AX tree already identifies the window and its observed children.
        // Vision-only snapshots need an explicit native window identity instead.
        let roots = windows.filter { elements.contains($0) || (elements.isEmpty && windowID($0) == window.windowID) }
        elements.formUnion(roots)
        var subscriptions = [app] + roots
        if let focused, elements.contains(focused) ||
            elementAttribute(focused, kAXWindowAttribute).flatMap(windowID) == window.windowID {
            elements.insert(focused)
            subscriptions.append(focused)
        }
        return subscriptions
    }
}

private final class AXChanges {
    var changed = false
    private var observers: [AXObserver] = []
    private var sources: AXChangeSources

    init(snapshot: Snapshot) {
        sources = AXChangeSources(snapshot)
        let callback: AXObserverCallback = { _, sender, _, context in
            guard let context else { return }
            let monitor = Unmanaged<AXChanges>.fromOpaque(context).takeUnretainedValue()
            if monitor.sources.accepts(sender) { monitor.changed = true }
        }
        for pid in Set(snapshot.windows.map(\.pid)) {
            var observer: AXObserver?
            guard AXObserverCreate(pid, callback, &observer) == .success, let observer else { continue }
            let app = AXUIElementCreateApplication(pid)
            let elements = sources.subscriptions(app: app, windows: attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? [],
                focused: elementAttribute(app, kAXFocusedUIElementAttribute))
            for element in elements {
                for name in [kAXValueChangedNotification, kAXSelectedTextChangedNotification, kAXFocusedUIElementChangedNotification,
                    kAXWindowCreatedNotification, kAXUIElementDestroyedNotification, kAXLayoutChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification] {
                    AXObserverAddNotification(observer, element, name as CFString, Unmanaged.passUnretained(self).toOpaque())
                }
            }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            observers.append(observer)
        }
    }

    deinit {
        for observer in observers { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
    }
}

func waitTimeout(_ args: [String: Any]) throws -> TimeInterval {
    guard let value = args["timeout"] else { return 5 }
    // Bound one polling operation, independently of task/model execution time.
    guard let timeout = value as? NSNumber, CFGetTypeID(timeout) != CFBooleanGetTypeID(),
          timeout.doubleValue.isFinite, (0.1...30).contains(timeout.doubleValue) else {
        throw ComputerFailure("invalid_arguments", "timeout must be within the 0.1...30 second native-wait safety boundary.")
    }
    return timeout.doubleValue
}

extension Computer {
    func wait(_ args: [String: Any], change: Bool) async throws -> [String: Any] {
        let timeout = try waitTimeout(args)
        let expectation = change ? nil : try AXExpectation(args["expect"])
        var target = args
        if args["pid"] == nil && args["scope"] == nil && args["display_id"] == nil, let lastObservation {
            target = lastObservation.observationArguments(mode: args["mode"] as? String ?? "ax")
        }
        target["mode"] = target["mode"] ?? "ax"
        target.removeValue(forKey: "diff_only")
        if !change && target["mode"] as? String == "vision" { throw ComputerFailure("invalid_arguments", "AX expectations require mode=ax or both.") }
        _ = try ObservationRequest(target)
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        var baseline: Data?
        var monitor: AXChanges?
        var latest: [String: Any]?
        while true {
            try Task.checkCancellation()
            do { latest = try await observe(target) }
            catch let error as ComputerFailure where error.code == "stale_snapshot" {
                if ProcessInfo.processInfo.systemUptime >= deadline { throw error }
                try await Task.sleep(nanoseconds: 30_000_000)
                continue
            }
            guard let current = lastObservation, var data = latest?["structuredContent"] as? [String: Any] else { preconditionFailure("Observation must store its snapshot") }
            let matched: Bool
            if change {
                // Notifications catch short-lived AX transitions; sampled AX and
                // pixels cover providers/canvases that emit no AX notifications.
                var fingerprint = try JSONSerialization.data(withJSONObject: current.rows, options: [.sortedKeys])
                if let image = (latest?["content"] as? [[String: Any]])?.first(where: { $0["type"] as? String == "image" })?["data"] as? String {
                    fingerprint.append(contentsOf: SHA256.hash(data: Data(image.utf8)))
                }
                matched = monitor?.changed == true || baseline.map { $0 != fingerprint } == true
                if baseline == nil { baseline = fingerprint; monitor = AXChanges(snapshot: current) }
            } else { matched = expectation!.satisfied(by: current) }
            let expired = ProcessInfo.processInfo.systemUptime >= deadline
            if matched || expired {
                data[change ? "changed" : "matched"] = matched
                data["timed_out"] = !matched
                var result = latest!
                result["structuredContent"] = data
                let text = try self.result(data)["content"] as! [[String: Any]]
                result["content"] = text + ((latest?["content"] as? [[String: Any]]) ?? []).filter { $0["type"] as? String == "image" }
                return result
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    func completeInput(_ evidence: [String: Any], args: [String: Any], ticket: Snapshot,
                       compareTo baseline: Snapshot? = nil, writeElement: AXUIElement? = nil) async throws -> [String: Any] {
        var data = evidence
        var images: [[String: Any]] = []
        var observed: Snapshot?
        var automaticDiff = false
        do {
            if args["expect"] != nil {
                var target = ticket.observationArguments()
                target["expect"] = args["expect"]; target["timeout"] = args["timeout"]
                let checked = try await wait(target, change: false)
                let state = checked["structuredContent"] as! [String: Any]
                data["verification"] = state["matched"] as? Bool == true ? "matched" : "timed_out"
                data["observation"] = state
                observed = lastObservation
                // A generic success label or another field containing the
                // expected text cannot confirm this control's formatted value.
                if let writeElement, let observed, data["readback"] as? String != "matched",
                   state["matched"] as? Bool == true {
                    let expect = try AXExpectation(args["expect"])
                    if expect.exists, expect.fields["value"] != nil,
                       observed.elements.indices.contains(where: {
                           CFEqual(observed.elements[$0].value, writeElement) && expect.matches(observed.rows[$0])
                       }) {
                        data["readback"] = "expected_value"
                    }
                }
            }
            // wait() already issued and validated a fresh AX ticket for this
            // exact target. Preserve the state that actually met the condition.
            if let after = args["after"] as? String,
               !(after == "ax" && observed?.mode == .ax && observed?.id == snapshot?.id) {
                let response = try await observe(ticket.observationArguments(mode: after))
                data["observation"] = response["structuredContent"]
                images = (response["content"] as? [[String: Any]] ?? []).filter { $0["type"] as? String == "image" }
                observed = lastObservation
            }
        } catch let error as ComputerFailure {
            // The input already happened. Preserve its delivery evidence instead
            // of reporting the observation failure as if nothing had been sent.
            data["after_error"] = ["code": error.code, "message": error.message]
            if var state = data["observation"] as? [String: Any] {
                // A failed replacement capture invalidates the earlier wait ticket.
                state["input_available"] = false
                data["observation"] = state
            }
        }
        if let baseline, baseline.hasWindowAX, args["expect"] == nil, args["after"] == nil {
            var target = baseline.observationArguments()
            target["diff_only"] = true
            do {
                let response = try await observe(target, inputBaseline: baseline)
                data["observation"] = response["structuredContent"]
                data.merge(response["input_changes"] as? [String: Any] ?? [:]) { _, new in new }
                automaticDiff = true
            } catch is ComputerFailure {
                // A best-effort sample does not change the delivery receipt.
                // The caller can still request another observation.
            }
        }
        if let baseline, let observed {
            data.merge(observed.changesSinceInput(baseline)) { _, new in new }
        }
        if hasUnconfirmedWrite(data) {
            data["message"] = "The write was delivered but the target value is unconfirmed. Inspect the field before submitting. Do not replay the write."
        } else if data["after_error"] != nil || data["verification"] as? String == "timed_out" {
            data["message"] = "The input was issued. Check the current application state before retrying."
        }
        // Bound model-facing AX summaries independently of full observations.
        var result = try self.result(data, observationBodyLimit: automaticDiff ? 4 * 1024 : nil)
        result["content"] = (result["content"] as! [[String: Any]]) + images
        return result
    }
}

func hasUnconfirmedWrite(_ evidence: [String: Any]) -> Bool {
    guard let readback = evidence["readback"] as? String else { return false }
    return readback != "matched" && readback != "expected_value"
}
