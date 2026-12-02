import Accelerate
import AVFoundation

final class Microphone {
    private let engine = AVAudioEngine()
    private var tap: AudioTap?
    private var configurationObserver: NSObjectProtocol?
    let format: AVAudioFormat

    init() throws {
        let input = engine.inputNode
        format = input.outputFormat(forBus: 0)
        guard input.inputFormat(forBus: 0).channelCount > 0, format.channelCount > 0,
              format.sampleRate > 0, format.commonFormat == .pcmFormatFloat32 else {
            throw SpeechFailure("microphone_unavailable", "No usable microphone is connected.")
        }
    }

    func start(
        append: @escaping (AVAudioPCMBuffer) throws -> Void,
        level: @escaping @MainActor (Float) -> Void,
        failed: @escaping @MainActor (Error) -> Void
    ) throws {
        let tap = AudioTap(append: append, level: level, failed: failed)
        self.tap = tap
        engine.inputNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 30),
                                    format: format) { buffer, _ in tap.receive(buffer) }
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { _ in
            DispatchQueue.main.async { failed(SpeechFailure("microphone_unavailable", "The microphone configuration changed.")) }
        }
        do { try engine.start() }
        catch { throw SpeechFailure("microphone_unavailable", error.localizedDescription) }
    }

    func stop() {
        guard let tap else { return }
        if let observer = configurationObserver { NotificationCenter.default.removeObserver(observer) }
        configurationObserver = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        tap.close()
        self.tap = nil
    }
}

private final class AudioTap {
    private let lock = NSLock()
    private var active = true
    private var meter = EnergyMeter()
    private let append: (AVAudioPCMBuffer) throws -> Void
    private let level: @MainActor (Float) -> Void
    private let failed: @MainActor (Error) -> Void

    init(append: @escaping (AVAudioPCMBuffer) throws -> Void, level: @escaping @MainActor (Float) -> Void,
         failed: @escaping @MainActor (Error) -> Void) {
        self.append = append
        self.level = level
        self.failed = failed
    }

    func receive(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard active else { return }
        do { try append(buffer) }
        catch {
            active = false
            DispatchQueue.main.async { self.failed(error) }
            return
        }
        // Core Audio can deliver several meter intervals in one callback.
        let arrival = DispatchTime.now()
        meter.consume(buffer) { offset, value in
            DispatchQueue.main.asyncAfter(deadline: arrival + offset) { self.level(value) }
        }
    }

    func close() {
        // The finalizer must see every append that was in flight when the tap was removed.
        lock.lock()
        active = false
        lock.unlock()
    }
}

struct EnergyMeter {
    private var frames = 0
    private var squares: Float = 0
    private var value: Float = 0

    mutating func consume(_ buffer: AVAudioPCMBuffer, emit: (Double, Float) -> Void) {
        guard let channels = buffer.floatChannelData else { return }
        let rate = buffer.format.sampleRate
        let interval = max(1, Int((rate / 30).rounded()))
        let count = Int(buffer.frameLength)
        var position = 0
        while position < count {
            let length = min(interval - frames, count - position)
            for channel in 0..<Int(buffer.format.channelCount) {
                var sum: Float = 0
                vDSP_svesq(channels[channel] + position * buffer.stride, buffer.stride, &sum, vDSP_Length(length))
                squares += sum
            }
            frames += length
            position += length
            if frames == interval {
                let power = squares / Float(frames * Int(buffer.format.channelCount))
                // Map the -60…0 dBFS range to bar height, with a faster attack than release.
                let target = min(1, max(0, 1 + 10 * log10(max(power, 1e-6)) / 60))
                value += (target - value) * (target > value ? 0.75 : 0.22)
                emit(Double(position) / rate, value)
                frames = 0
                squares = 0
            }
        }
    }
}
