import AVFoundation
import Foundation
import Speech

struct SpeechFailure: LocalizedError {
    let code: String
    let errorDescription: String?

    init(_ code: String, _ message: String) {
        self.code = code
        errorDescription = message
    }
}

enum RecognitionUpdate {
    case transcript(String, String)
    case audio(String, Int)
    case finished
    case failed(Error)
}

// Audio buffers arrive serially from the input tap. The lifecycle callbacks run on main.
struct Recognition {
    let append: (AVAudioPCMBuffer) throws -> Void
    let finish: @MainActor () -> Void
    let cancel: @MainActor () -> Void
}

@MainActor final class DictationServer {
    private struct Command: Decodable {
        enum Kind: String, Decodable { case status, start, stop, cancel }
        enum Mode: String, Decodable { case apple, capture }
        let type: Kind
        let locale: String?
        let mode: Mode?
        let contextualStrings: [String]?
    }

    private enum State: String { case idle, starting, recording, stopping }
    private var state = State.idle
    private var activeMode = Command.Mode.apple
    private var generation = 0
    private var startup: Task<Void, Never>?
    private var capture: Microphone?
    private var recognition: Recognition?

    func receive(_ line: String) {
        let command: Command
        do { command = try JSONDecoder().decode(Command.self, from: Data(line.utf8)) }
        catch {
            fail(SpeechFailure("invalid_command", "Invalid voice command."))
            return
        }
        switch command.type {
        case .status: emit(["type": "state", "state": state.rawValue])
        case .start:
            guard state == .idle else {
                fail(SpeechFailure("invalid_command", "Dictation is already active."))
                return
            }
            let locale = command.locale.map { Locale(identifier: $0) } ?? .current
            let mode = command.mode ?? .apple
            activeMode = mode
            setState(.starting)
            let current = generation
            startup = Task {
                do { try await start(locale, command.contextualStrings ?? [], mode: mode, generation: current) }
                catch { if generation == current { fail(error) } }
            }
        case .cancel: reset()
        case .stop:
            if state == .starting {
                if activeMode == .capture {
                    let (wav, durationMs) = WavEncoder().encode()
                    emit(["type": "audio", "wavBase64": wav.base64EncodedString(), "durationMs": durationMs])
                } else {
                    emit(["type": "transcript", "finalText": "", "volatileText": ""])
                }
                reset()
                return
            }
            guard state == .recording else { return }
            setState(.stopping)
            capture?.stop()
            recognition?.finish()
        }
    }

    private func start(_ locale: Locale, _ context: [String], mode: Command.Mode, generation current: Int) async throws {
        try Task.checkCancellation()
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw SpeechFailure("microphone_denied", "Allow Yakitori Speech to use the microphone in System Settings.")
        }
        try Task.checkCancellation()
        let microphone = try Microphone()
        let update: @MainActor (RecognitionUpdate) -> Void = { [weak self] event in
            guard let self, self.generation == current else { return }
            switch event {
            case .transcript(let final, let volatile):
                self.emit(["type": "transcript", "finalText": final, "volatileText": volatile])
            case .audio(let wavBase64, let durationMs):
                self.emit(["type": "audio", "wavBase64": wavBase64, "durationMs": durationMs])
            case .finished: self.reset()
            case .failed(let error): self.fail(error)
            }
        }
        let engine: Recognition
        switch mode {
        case .capture:
            engine = try captureDictation(microphone.format, update)
        case .apple:
            let hints = DictationVocabulary.hints(for: context)
            engine = try await recognitionEngine(locale, hints, microphone.format, update)
        }
        guard !Task.isCancelled else { engine.cancel(); return }
        capture = microphone
        recognition = engine
        try microphone.start(append: engine.append, level: { [weak self] level in
            guard let self, self.generation == current, self.state == .recording else { return }
            self.emit(["type": "level", "level": level])
        }, failed: { update(.failed($0)) })
        setState(.recording)
    }

    private func recognitionEngine(
        _ locale: Locale, _ context: [String], _ format: AVAudioFormat,
        _ update: @escaping @MainActor (RecognitionUpdate) -> Void
    ) async throws -> Recognition {
        #if compiler(>=6.2)
        if #available(macOS 26, *), let engine = try await installedDictation(locale, context, format, update) {
            return engine
        }
        #endif
        return try await legacyDictation(locale, context, update)
    }

    private func fail(_ error: Error) {
        emit(["type": "error", "code": (error as? SpeechFailure)?.code ?? "recognition_failed",
              "message": error.localizedDescription])
        reset()
    }

    private func reset() {
        generation += 1
        activeMode = .apple
        startup?.cancel()
        startup = nil
        capture?.stop()
        capture = nil
        recognition?.cancel()
        recognition = nil
        setState(.idle)
    }

    func shutdown() -> Never {
        // EOF can arrive while an OS permission sheet or a final result is pending.
        startup?.cancel()
        capture?.stop()
        recognition?.cancel()
        exit(0)
    }

    private func setState(_ value: State) {
        state = value
        emit(["type": "state", "state": value.rawValue])
    }

    private func emit(_ event: [String: Any]) {
        // All events contain only locally constructed JSON primitives.
        var data = try! JSONSerialization.data(withJSONObject: event, options: .withoutEscapingSlashes)
        data.append(10)
        FileHandle.standardOutput.write(data)
    }
}
