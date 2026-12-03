import CoreGraphics
import Foundation

// The SDK's kCGAnyInputEventType is a C macro. The HID state table tracks
// hardware sources independently of the helper's private Quartz event source.
private let anyInputEvent = CGEventType(rawValue: UInt32.max)!

func hardwareInputIdleSeconds() -> TimeInterval {
    CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInputEvent)
}

extension Computer {
    func requireIdleForeground(_ foreground: Bool) throws {
        guard !foreground || hardwareIdleSeconds() >= 3 else {
            throw ComputerFailure("user_input_active", "Recent hardware input has priority on the shared desktop. Use background window coordinates, AX press/set_value/invoke_menu, or a CLI or file operation. Inspect the target before continuing an interrupted action.")
        }
    }
}
