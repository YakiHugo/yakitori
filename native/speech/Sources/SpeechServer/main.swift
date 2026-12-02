import AppKit
import ApplicationProxy
import Darwin

if CommandLine.arguments.contains("--stdio") {
    try proxyThroughApplication()
    exit(0)
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let server = MainActor.assumeIsolated { DictationServer() }
if let index = CommandLine.arguments.firstIndex(of: "--parent"),
   let value = CommandLine.arguments.dropFirst(index + 1).first,
   let parent = Int32(value) {
    let source = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global(qos: .userInitiated))
    // Core Audio can block the main thread. Proxy death must still release its microphone.
    source.setEventHandler { _exit(0) }
    source.resume()
    // Register before checking in case the proxy exited during LaunchServices startup.
    if kill(parent, 0) != 0 { exit(0) }
    withExtendedLifetime(source) { runServer() }
} else {
    exit(0)
}

func runServer() {
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() { DispatchQueue.main.async { server.receive(line) } }
        // Give queued commands and normal tap removal one second after EOF.
        // A stalled Core Audio call on main must not outlive its desktop client.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1) { _exit(0) }
        DispatchQueue.main.async { server.shutdown() }
    }
    application.run()
}
