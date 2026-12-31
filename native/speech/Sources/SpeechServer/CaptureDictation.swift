import AVFoundation
import Foundation

struct WavEncoder {
    static let sampleRate = 16_000
    static let channels = 1
    static let bitsPerSample = 16
    static let maxPCMBytes = sampleRate * (bitsPerSample / 8) * 300

    static var outputFormat: AVAudioFormat {
        AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Double(sampleRate),
            channels: AVAudioChannelCount(channels),
            interleaved: true
        )!
    }

    private var pcm = Data()
    let maxBytes: Int

    init(maxBytes: Int = WavEncoder.maxPCMBytes) {
        self.maxBytes = maxBytes
    }

    mutating func append(_ buffer: AVAudioPCMBuffer) throws {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return }
        guard let channelData = buffer.int16ChannelData else {
            throw SpeechFailure("recognition_failed", "Expected 16-bit PCM audio buffer.")
        }
        let byteCount = frames * MemoryLayout<Int16>.size * Self.channels
        guard pcm.count + byteCount <= maxBytes else {
            throw SpeechFailure("recognition_failed", "Recording reached the 5-minute limit.")
        }
        #if _endian(little)
        pcm.append(
            UnsafeRawPointer(channelData[0]).assumingMemoryBound(to: UInt8.self),
            count: byteCount
        )
        #else
        let samples = UnsafeBufferPointer(start: channelData[0], count: frames)
        pcm.reserveCapacity(pcm.count + byteCount)
        for sample in samples {
            var little = sample.littleEndian
            withUnsafeBytes(of: &little) { pcm.append(contentsOf: $0) }
        }
        #endif
    }

    mutating func clear() {
        pcm.removeAll(keepingCapacity: false)
    }

    var durationMs: Int {
        let byteRate = Self.sampleRate * Self.channels * (Self.bitsPerSample / 8)
        return Int((Double(pcm.count) * 1000.0 / Double(byteRate)).rounded())
    }

    func encode() -> (wav: Data, durationMs: Int) {
        let dataSize = UInt32(pcm.count)
        let byteRate = UInt32(Self.sampleRate * Self.channels * (Self.bitsPerSample / 8))
        let blockAlign = UInt16(Self.channels * (Self.bitsPerSample / 8))
        var header = Data(capacity: 44 + pcm.count)
        header.append(contentsOf: "RIFF".utf8)
        header.appendLittleEndian(UInt32(36) + dataSize)
        header.append(contentsOf: "WAVE".utf8)
        header.append(contentsOf: "fmt ".utf8)
        header.appendLittleEndian(UInt32(16))
        header.appendLittleEndian(UInt16(1))
        header.appendLittleEndian(UInt16(Self.channels))
        header.appendLittleEndian(UInt32(Self.sampleRate))
        header.appendLittleEndian(byteRate)
        header.appendLittleEndian(blockAlign)
        header.appendLittleEndian(UInt16(Self.bitsPerSample))
        header.append(contentsOf: "data".utf8)
        header.appendLittleEndian(dataSize)
        header.append(pcm)
        return (header, durationMs)
    }
}

private extension Data {
    mutating func appendLittleEndian<T: FixedWidthInteger>(_ value: T) {
        var little = value.littleEndian
        Swift.withUnsafeBytes(of: &little) { append(contentsOf: $0) }
    }
}

private final class LockedWavEncoder {
    private let lock = NSLock()
    private var encoder = WavEncoder()
    private var cancelled = false

    func append(_ buffer: AVAudioPCMBuffer) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !cancelled else { return }
        try encoder.append(buffer)
    }

    func takeEncoded() -> (wav: Data, durationMs: Int)? {
        lock.lock()
        defer { lock.unlock() }
        guard !cancelled else { return nil }
        let encoded = encoder.encode()
        encoder.clear()
        return encoded
    }

    func clear() {
        lock.lock()
        cancelled = true
        encoder.clear()
        lock.unlock()
    }
}

@MainActor func captureDictation(
    _ inputFormat: AVAudioFormat,
    _ update: @escaping @MainActor (RecognitionUpdate) -> Void
) throws -> Recognition {
    let conversion = try DictationAudioConverter(from: inputFormat, to: WavEncoder.outputFormat)
    let storage = LockedWavEncoder()
    return Recognition(
        append: { buffer in
            try conversion.append(buffer) { converted in
                try storage.append(converted)
            }
        },
        finish: {
            do {
                try conversion.finish { converted in
                    try storage.append(converted)
                }
            } catch {
                storage.clear()
                update(.failed(error))
                return
            }
            guard let (wav, durationMs) = storage.takeEncoded() else { return }
            update(.audio(wav.base64EncodedString(), durationMs))
            update(.finished)
        },
        cancel: {
            storage.clear()
        }
    )
}
