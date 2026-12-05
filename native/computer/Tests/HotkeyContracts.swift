import AppKit

@MainActor func verifyHotkeyContracts() async throws {
    for chord in ["Control+Super+q", "CMD+SHIFT+Q", "OPT+SHIFT+COMMAND+Q", "FN+ctrl+CMD+q",
                  "POWER", "Option+CMD+Power", "CTRL+SHIFT+Power", "CTRL+CMD+Power",
                  "CTRL+Option+CMD+Power", "OPT+CMD+Media Eject", "CTRL+CMD+Eject"] {
        Contracts.rejects(code: "hotkey_blocked") { try validateInput("key", ["key": chord]) }
    }
    for action in ["click", "drag"] {
        Contracts.rejects(code: "hotkey_blocked") {
            try validateInput(action, ["key": "cmd+q", "modifiers": ["control"]])
        }
    }
    Contracts.rejects(code: "hotkey_blocked") {
        try validateInput("keys", ["keys": ["A", "SHIFT+Q"], "modifiers": ["command"]])
    }
    let quit = try validateInput("key", ["key": "Q", "modifiers": ["command"]]).chords
    precondition(quit.count == 1 && quit[0].code == 12 && quit[0].flags == .maskCommand)
    try validateInput("click", ["key": "Q", "modifiers": ["shift"]])
    Contracts.rejects(code: "invalid_arguments") { try validateInput("key", ["key": "EJECT"]) }

    // An impossible process incarnation fails if execution starts before checking
    // the last chord. Neither path can deliver input to an application.
    let selector = ["role": "AXTextField"]
    do {
        _ = try await Computer().sequence(["scope": "app", "pid": NSNumber(value: Int32.max), "launch_time": -1.0,
            "steps": [["action": "type", "text": "x", "selector": selector],
                      ["action": "key", "key": "Q", "modifiers": ["shift", "command"], "selector": selector]]])
        preconditionFailure("Sequence dispatched a blocked system shortcut")
    } catch let failure as ComputerFailure {
        precondition(failure.code == "hotkey_blocked", "Expected sequence preflight rejection, received \(failure.code)")
    }
}
