import AVFoundation
import CoreMedia

@main enum SpeechContracts {
    static func main() throws {
        testPartialPhrasesCanBeRevisedRevokedAndFinalizedWithoutReissue()
        testChineseDictationPreservesCommandsAndIdentifiers()
        testMeterRespondsToAmplitudeAtThirtyFramesPerSecondAcrossTapBoundaries()
        try testConvertingAndFlushingPreservesBothChannelsAndDurationAcrossChunks()
        try testWavEncoderBuildsValidRiffHeaderAndEnforcesCap()
        print("Speech contracts passed")
    }

    private static func range(_ start: Int64, _ length: Int64) -> CMTimeRange {
        CMTimeRange(start: CMTime(value: start, timescale: 1), duration: CMTime(value: length, timescale: 1))
    }

    static func testPartialPhrasesCanBeRevisedRevokedAndFinalizedWithoutReissue() {
        var text = DictationTranscript()
        text.apply("Good", over: range(0, 1), finalizedThrough: .zero)
        text.apply(" mourning", over: range(1, 1), finalizedThrough: .zero)
        precondition(text.volatile == "Good mourning")
        text.apply(" morning", over: range(1, 1), finalizedThrough: range(0, 1).end)
        precondition(text.final == "Good")
        precondition(text.volatile == " morning")
        text.apply("", over: range(1, 1), finalizedThrough: range(0, 1).end)
        precondition(text.volatile == "")
        text.apply(" evening.", over: range(1, 2), finalizedThrough: range(1, 2).end)
        precondition(text.final == "Good evening.")
    }

    static func testChineseDictationPreservesCommandsAndIdentifiers() {
        let text = "把 react组件改成 typescript ，检查 src/react.ts、react-dom 和 react_test，再运行 pnpm add react。"
        precondition(DictationVocabulary.formatChinese(text) ==
            "把 React 组件改成 TypeScript，检查 src/react.ts、react-dom 和 react_test，再运行 pnpm add react。")
    }

    static func testMeterRespondsToAmplitudeAtThirtyFramesPerSecondAcrossTapBoundaries() {
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 400)!
        buffer.frameLength = 400
        let channel = buffer.floatChannelData![0]
        var meter = EnergyMeter()
        var levels = [Float]()
        for amplitude: Float in [0, 1, 0] {
            channel.update(repeating: amplitude, count: 400)
            for _ in 0..<4 { meter.consume(buffer) { _, value in levels.append(value) } }
        }
        precondition(levels.count == 3)
        precondition(levels[0] == 0)
        precondition((0...1).contains(levels[1]))
        precondition(levels[1] > levels[2])
        precondition(levels[2] > 0)
    }

    static func testConvertingAndFlushingPreservesBothChannelsAndDurationAcrossChunks() throws {
        let input = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                                  channels: 1, interleaved: false)!
        let conversion = try DictationAudioConverter(from: input, to: output)
        let buffer = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: 480)!
        buffer.frameLength = 480
        let inputChannels = buffer.floatChannelData!
        var samples: [Int16] = []
        let collect: (AVAudioPCMBuffer) throws -> Void = { chunk in
            precondition(chunk.format == output)
            let data = chunk.int16ChannelData![0]
            samples.append(contentsOf: UnsafeBufferPointer(start: data, count: Int(chunk.frameLength)))
        }
        // A stereo interface may carry the microphone on either input.
        for active in 0..<2 {
            inputChannels[active].update(repeating: 1, count: 480)
            inputChannels[1 - active].update(repeating: 0, count: 480)
            for _ in 0..<5 { try conversion.append(buffer, yield: collect) }
        }
        try conversion.finish(yield: collect)
        precondition(samples.count == 1600)
        precondition(samples[400] > 15_000 && samples[1200] > 15_000)
    }

    static func testWavEncoderBuildsValidRiffHeaderAndEnforcesCap() throws {
        let input = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let conversion = try DictationAudioConverter(from: input, to: WavEncoder.outputFormat)
        let buffer = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: 480)!
        buffer.frameLength = 480
        let inputChannels = buffer.floatChannelData!
        var encoder = WavEncoder()
        for active in 0..<2 {
            inputChannels[active].update(repeating: 1, count: 480)
            inputChannels[1 - active].update(repeating: 0, count: 480)
            for _ in 0..<5 {
                try conversion.append(buffer) { try encoder.append($0) }
            }
        }
        try conversion.finish { try encoder.append($0) }
        let (wav, durationMs) = encoder.encode()
        let expectedDataSize = 1600 * 2
        precondition(durationMs == 100)
        precondition(wav.count == 44 + expectedDataSize)
        precondition(String(decoding: wav[0..<4], as: UTF8.self) == "RIFF")
        precondition(readUInt32LE(wav, offset: 4) == UInt32(36 + expectedDataSize))
        precondition(String(decoding: wav[8..<12], as: UTF8.self) == "WAVE")
        precondition(String(decoding: wav[12..<16], as: UTF8.self) == "fmt ")
        precondition(readUInt32LE(wav, offset: 16) == 16)
        precondition(readUInt16LE(wav, offset: 20) == 1)
        precondition(readUInt16LE(wav, offset: 22) == 1)
        precondition(readUInt32LE(wav, offset: 24) == 16_000)
        precondition(readUInt32LE(wav, offset: 28) == 32_000)
        precondition(readUInt16LE(wav, offset: 32) == 2)
        precondition(readUInt16LE(wav, offset: 34) == 16)
        precondition(String(decoding: wav[36..<40], as: UTF8.self) == "data")
        precondition(readUInt32LE(wav, offset: 40) == UInt32(expectedDataSize))
        precondition(readInt16LE(wav, offset: 44 + 400 * 2) > 15_000)
        precondition(readInt16LE(wav, offset: 44 + 1200 * 2) > 15_000)

        var capped = WavEncoder(maxBytes: 100)
        let small = AVAudioPCMBuffer(pcmFormat: WavEncoder.outputFormat, frameCapacity: 60)!
        small.frameLength = 60
        var threwLimit = false
        do {
            try capped.append(small)
        } catch let failure as SpeechFailure {
            threwLimit = failure.code == "recognition_failed"
        }
        precondition(threwLimit)
    }

    private static func readUInt16LE(_ data: Data, offset: Int) -> UInt16 {
        UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
    }

    private static func readInt16LE(_ data: Data, offset: Int) -> Int16 {
        Int16(bitPattern: readUInt16LE(data, offset: offset))
    }

    private static func readUInt32LE(_ data: Data, offset: Int) -> UInt32 {
        UInt32(data[offset])
            | (UInt32(data[offset + 1]) << 8)
            | (UInt32(data[offset + 2]) << 16)
            | (UInt32(data[offset + 3]) << 24)
    }
}
