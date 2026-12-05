import ApplicationServices
import Foundation

@MainActor func permissionContracts() async throws {
    precondition(sessionScreenLocked(["CGSSessionScreenIsLocked": true] as CFDictionary) == true)
    precondition(sessionScreenLocked(["CGSSessionScreenIsLocked": false] as CFDictionary) == false)
    precondition(sessionScreenLocked([:] as CFDictionary) == false)
    precondition(sessionScreenLocked(["CGSSessionScreenIsLocked": "true"] as CFDictionary) == nil)
    precondition(sessionScreenLocked(nil) == nil)

    let computer = Computer(screenLocked: { true })
    for action in ["observe", "click", "list", "permissions", "isolation"] {
        do {
            _ = try await computer.execute(["action": action, "isolation_action": "conceal"])
            preconditionFailure("A locked session accepted \(action)")
        } catch let failure as ComputerFailure { precondition(failure.code == "screen_locked") }
    }
    let status = try await computer.execute(["action": "status"])["structuredContent"] as? [String: Any]
    precondition(status?["screenLocked"] as? Bool == true)
    try await computer.reset(releaseDisplay: true)

    let pid: pid_t = 42
    for (trusted, expected) in [(false, "permission_required"), (true, "app_control_not_allowed")] {
        let failure = Contracts.rejects(code: expected) {
            _ = try applicationAXWindows(pid, copyAttribute: { _, _, _ in .apiDisabled }, trusted: { trusted })
        }
        precondition(failure.evidence["pid"] as? Int32 == pid)
        precondition(failure.evidence["ax_error"] as? Int32 == -25211)
    }
    // A closed target or unavailable window list cannot establish a permission denial.
    for error: AXError in [.noValue, .cannotComplete, .invalidUIElement] {
        let windows = try applicationAXWindows(pid, copyAttribute: { _, _, _ in error }, trusted: { true })
        precondition(windows.isEmpty)
    }

    let current = getpid(), birth = processLaunchDate(current)!.timeIntervalSince1970
    Contracts.rejects(code: "app_control_not_allowed") {
        try checkMissingAXTarget(current, expectedLaunch: birth, mode: .both) { target in
            try checkApplicationAccessibility(.apiDisabled, pid: target, trusted: true)
        }
    }
    Contracts.rejects(code: "stale_snapshot") {
        try checkMissingAXTarget(current, expectedLaunch: birth - 1, mode: .ax) { _ in
            preconditionFailure("Must not probe a replacement process")
        }
    }
    try checkMissingAXTarget(current, expectedLaunch: birth, mode: .vision) { _ in
        preconditionFailure("Vision observation must not probe Accessibility")
    }
}
