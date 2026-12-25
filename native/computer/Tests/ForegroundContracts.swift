import Foundation

@MainActor func verifyForegroundInput() async throws {
    var idle = 2.999
    let computer = Computer(screenLocked: { false }, hardwareIdleSeconds: { idle })
    // An empty app inventory cannot address a real target if admission regresses.
    let ticket = Snapshot(scope: .app, frame: .zero, windows: [], display: nil,
                          imageWidth: nil, imageHeight: nil, elements: [])
    computer.snapshot = ticket
    do {
        _ = try await computer.execute(["action": "key", "key": "A", "delivery": "foreground", "snapshot_id": ticket.id])
        preconditionFailure("Foreground input proceeded during hardware activity.")
    } catch let failure as ComputerFailure {
        precondition(failure.code == "user_input_active")
        precondition(computer.snapshot?.id == ticket.id)
    }
    idle = 0
    try computer.requireIdleForeground(false)
    Contracts.rejects(code: "user_input_active") {
        try computer.requireIdleForeground(true)
    }
    idle = 3
    try computer.requireIdleForeground(true)

    // Inject only routing metadata. Never install an AppKit monitor or send
    // real input from the contract executable.
    var route: WindowInputMonitor.Listener?
    computer.windowInput.subscribe = { send in
        route = send
        return { route = nil }
    }
    var interruptions = 0
    computer.onWindowInput = { interruptions += 1 }
    let target = WindowIdentity(pid: getpid(), launched: processLaunchDate(getpid()), windowID: 7, frame: .zero, layer: 0)
    try computer.watchInput(in: [target])
    let now = ProcessInfo.processInfo.systemUptime
    route?(getpid(), 8, now)
    route?(getppid(), 7, now)
    route?(getpid(), 7, 0)
    precondition(!computer.yielded && computer.snapshot?.id == ticket.id)
    route?(getpid(), 7, now)
    route?(getpid(), 7, now)
    precondition(computer.yielded && computer.snapshot == nil && interruptions == 1)
    do {
        _ = try await computer.execute(["action": "sequence"])
        preconditionFailure("A queued batch survived the user's input.")
    } catch let failure as ComputerFailure { precondition(failure.code == "user_input_active") }
    try await computer.reset()
    precondition(route == nil && !computer.yielded)
    do {
        _ = try await computer.execute(["action": "sequence"])
        preconditionFailure("A resumed turn bypassed a fresh observation.")
    } catch let failure as ComputerFailure { precondition(failure.code == "stale_snapshot") }
}
