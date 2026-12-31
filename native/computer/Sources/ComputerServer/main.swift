import AppKit
import ApplicationProxy
import ComputerCore
import Darwin

if CommandLine.arguments.contains("--mcp-manifest") {
    // Build-time only. Do not initialize AppKit or touch the desktop.
    FileHandle.standardOutput.write(try JSONSerialization.data(
        withJSONObject: ComputerProtocol.catalog, options: [.sortedKeys]))
    exit(0)
}

if CommandLine.arguments.contains("--display-service") {
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    Task { @MainActor in
        do { try await runDisplayService() }
        catch { FileHandle.standardError.write(Data("Display service failed: \(error)\n".utf8)); exit(1) }
    }
    application.run()
    exit(0)
}

if CommandLine.arguments.contains("--mcp") {
    try proxyThroughApplication()
    exit(0)
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let server = MainActor.assumeIsolated { Server() }
let signals = [SIGINT, SIGTERM].map { code -> DispatchSourceSignal in
    signal(code, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: code, queue: .main)
    source.setEventHandler { Task { @MainActor in server.shutdown() } }
    source.resume()
    return source
}
if let parentIndex = CommandLine.arguments.firstIndex(of: "--parent"),
   CommandLine.arguments.indices.contains(parentIndex + 1),
   let parent = Int32(CommandLine.arguments[parentIndex + 1]) {
    // LaunchServices owns this process, so its real parent is not the MCP
    // client. Watch the proxy explicitly to prevent orphaned capture services.
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
        if kill(parent, 0) != 0 { Task { @MainActor in server.shutdown() } }
    }
}
DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
        DispatchQueue.main.async { server.receive(line) }
    }
    DispatchQueue.main.async { server.shutdown() }
}
application.run()

enum ComputerProtocol {
    static let legacy = "2025-11-25"
    static let modern = "2026-07-28"
    static let info = ["name": "yakitori-computer", "version": "0.1.0"]
    static let capabilities = ["tools": [String: Bool]()]
    static let catalog: [String: Any] = ["tools": computerTools.map(\.data)]

    static func complete(_ body: [String: Any], cacheable: Bool = false) -> [String: Any] {
        var result = body
        result["resultType"] = "complete"
        if cacheable {
            result["ttlMs"] = 0
            result["cacheScope"] = "private"
        }
        return result
    }
}

@MainActor final class Server {
    let computer = Computer()
    var pending: [(request: [String: Any], modern: Bool)] = []
    var legacyInitialized = false
    var active: (id: String, task: Task<Void, Never>)?
    var closing = false
    var finishingShutdown = false

    init() {
        computer.onPreviewTarget = { [weak self] params in
            guard let self, !closing else { return }
            reply(["method": "notifications/yakitori/preview-target", "params": params])
        }
        computer.onWindowInput = { [weak self] in
            guard let self, !closing else { return }
            active?.task.cancel()
            reply(["method": "notifications/yakitori/window-input"])
        }
    }

    func receive(_ line: String) {
        do {
            guard let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                  request["jsonrpc"] as? String == "2.0", let method = request["method"] as? String else {
                reply(["id": NSNull(), "error": ["code": -32600, "message": "Invalid JSON-RPC request."]])
                return
            }
            if method == "notifications/cancelled" {
                let id = (request["params"] as? [String: Any])?["requestId"]
                if let id, active?.id == requestID(id) { active?.task.cancel() }
                pending.removeAll { requestID($0.request["id"]) == requestID(id) }
                return
            }
            guard let id = request["id"], !closing else { return }
            if method == "initialize" {
                legacyInitialized = true
                reply(["id": id, "result": ["protocolVersion": ComputerProtocol.legacy,
                    "capabilities": ComputerProtocol.capabilities, "serverInfo": ComputerProtocol.info]])
                return
            }
            if method == "server/discover" {
                reply(["id": id, "result": ComputerProtocol.complete([
                    "supportedVersions": [ComputerProtocol.modern], "capabilities": ComputerProtocol.capabilities,
                    "_meta": ["io.modelcontextprotocol/serverInfo": ComputerProtocol.info],
                ], cacheable: true)])
                return
            }
            let meta = (request["params"] as? [String: Any])?["_meta"] as? [String: Any]
            let version = meta?["io.modelcontextprotocol/protocolVersion"] as? String
            if let version, version != ComputerProtocol.modern {
                reply(["id": id, "error": ["code": -32022, "message": "Unsupported protocol version.",
                    "data": ["requested": version, "supported": [ComputerProtocol.modern]]]])
                return
            }
            let modern = version != nil
            if modern {
                guard meta?["io.modelcontextprotocol/clientCapabilities"] is [String: Any],
                      meta?["io.modelcontextprotocol/clientInfo"] is [String: Any] else {
                    reply(["id": id, "error": ["code": -32602, "message": "Missing MCP client metadata."]])
                    return
                }
            } else if !legacyInitialized && method != "ping" {
                reply(["id": id, "error": ["code": -32600, "message": "Missing MCP protocol version or initialize."]])
                return
            }
            switch method {
            case "ping":
                reply(["id": id, "result": modern ? ComputerProtocol.complete([:]) : [:]])
            case "tools/list":
                let catalog = ComputerProtocol.catalog
                reply(["id": id, "result": modern ? ComputerProtocol.complete(catalog, cacheable: true) : catalog])
            case "tools/call":
                pending.append((request, modern))
                drain()
            default:
                reply(["id": id, "error": ["code": -32601, "message": "Unknown method."]])
            }
        } catch {
            reply(["id": NSNull(), "error": ["code": -32700, "message": "Invalid JSON."]])
        }
    }

    func drain() {
        guard active == nil, !pending.isEmpty, !closing else { return }
        let (request, modern) = pending.removeFirst()
        let id = request["id"]!
        active = (requestID(id), Task { @MainActor in
            defer {
                active = nil
                if closing { finishShutdown() }
                drain()
            }
            var result: [String: Any]
            do {
                try Task.checkCancellation()
                let params = request["params"] as? [String: Any] ?? [:]
                let name = params["name"] as? String
                guard let tool = computerTools.first(where: { $0.name == name }) else {
                    throw ComputerFailure("unknown_tool", "Unknown computer tool.")
                }
                let args = params["arguments"] as? [String: Any] ?? [:]
                guard let action = args["action"] as? String, tool.actions.contains(action),
                      args.keys.allSatisfy({ $0 == "action" || tool.fields.contains($0) }) else {
                    throw ComputerFailure("invalid_arguments", "Action or fields do not belong to the selected computer tool.")
                }
                if action == "turn_ended" {
                    try await computer.reset()
                    result = ["content": [["type": "text", "text": "Computer state released."]]]
                } else {
                    result = try await computer.execute(args)
                }
            } catch {
                let failure = error as? ComputerFailure
                let code = error is CancellationError ? "cancelled" : failure?.code ?? "native_error"
                let message = error is CancellationError ? "Computer operation stopped. An input may have partly completed; observe before continuing." : failure?.message ?? error.localizedDescription
                let evidence = (failure?.evidence ?? [:]).merging(["code": code, "message": message]) { _, value in value }
                result = ["isError": true, "content": [["type": "text", "text": "\(code): \(message)"]], "structuredContent": evidence]
            }
            guard !Task.isCancelled || computer.yielded else { return }
            if computer.yielded {
                result = ["isError": true, "content": [["type": "text", "text": "The user is operating this window. Stop and wait for the user to continue."]]]
            }
            reply(["id": id, "result": modern ? ComputerProtocol.complete(result) : result])
        })
    }

    func shutdown() {
        closing = true
        pending.removeAll()
        guard let active else { finishShutdown(); return }
        active.task.cancel()
    }

    func finishShutdown() {
        guard !finishingShutdown else { return }
        finishingShutdown = true
        Task { @MainActor in
            do { try await computer.reset(releaseDisplay: true); exit(0) }
            catch { FileHandle.standardError.write(Data("Native cleanup failed; display service retains recovery: \(error)\n".utf8)); exit(1) }
        }
    }

    func reply(_ body: [String: Any]) {
        var response = body
        response["jsonrpc"] = "2.0"
        do {
            var data = try JSONSerialization.data(withJSONObject: response, options: [.sortedKeys])
            data.append(10)
            FileHandle.standardOutput.write(data)
        } catch {
            FileHandle.standardError.write(Data("Invalid native response: \(error)\n".utf8))
            exit(1)
        }
    }
}

func requestID(_ value: Any?) -> String {
    if let value = value as? String { return "string:\(value)" }
    if let value = value as? NSNumber { return "number:\(value)" }
    return "null"
}
