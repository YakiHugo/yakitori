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
}
