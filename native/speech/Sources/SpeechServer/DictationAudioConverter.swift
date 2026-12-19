import AVFoundation

final class DictationAudioConverter {
    private let converter: AVAudioConverter
    private let format: AVAudioFormat
    private var capacity: AVAudioFrameCount = 1

    init(from input: AVAudioFormat, to output: AVAudioFormat) throws {
        guard let converter = AVAudioConverter(from: input, to: output) else {
            throw SpeechFailure("recognition_failed", "Could not convert microphone audio to the dictation format.")
        }
        // The default stereo-to-mono mapping drops the right input entirely.
        converter.downmix = input.channelCount > output.channelCount
        self.converter = converter
        format = output
    }

    func append(_ buffer: AVAudioPCMBuffer, yield: (AVAudioPCMBuffer) throws -> Void) throws {
        capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)) + 1
        var supplied = false
        try convert(yield: yield) { _, status in
            status.pointee = supplied ? .noDataNow : .haveData
            if supplied { return nil }
            supplied = true
            return buffer
        }
    }

    func finish(yield: (AVAudioPCMBuffer) throws -> Void) throws {
        try convert(yield: yield) { _, status in
            status.pointee = .endOfStream
            return nil
        }
    }

    private func convert(yield: (AVAudioPCMBuffer) throws -> Void, input: @escaping AVAudioConverterInputBlock) throws {
        while let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) {
            var error: NSError?
            let status = converter.convert(to: output, error: &error, withInputFrom: input)
            if status == .error {
                throw error ?? SpeechFailure("recognition_failed", "The microphone audio conversion failed.")
            }
            if output.frameLength > 0 { try yield(output) }
            if status != .haveData || output.frameLength == 0 { return }
        }
        throw SpeechFailure("recognition_failed", "Could not allocate a dictation audio buffer.")
    }
}
