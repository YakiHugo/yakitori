import AVFoundation
import CoreMedia

@main enum SpeechContracts {
    static func main() throws {
        testPartialPhrasesCanBeRevisedRevokedAndFinalizedWithoutReissue()
        testChineseDictationPreservesCommandsAndIdentifiers()
        testMeterRespondsToAmplitudeAtThirtyFramesPerSecondAcrossTapBoundaries()
        try testConvertingAndFlushingPreservesDurationAcrossChunks()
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

    static func testConvertingAndFlushingPreservesDurationAcrossChunks() throws {
        let input = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                                  channels: 1, interleaved: false)!
        let conversion = try DictationAudioConverter(from: input, to: output)
        let buffer = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: 480)!
        buffer.frameLength = 480
        let inputChannels = buffer.floatChannelData!
        for channel in 0..<2 { inputChannels[channel].update(repeating: 0.5, count: 480) }
        var samples: [Int16] = []
        let collect: (AVAudioPCMBuffer) throws -> Void = { chunk in
            precondition(chunk.format == output)
            let data = chunk.int16ChannelData![0]
            samples.append(contentsOf: UnsafeBufferPointer(start: data, count: Int(chunk.frameLength)))
        }
        for _ in 0..<10 { try conversion.append(buffer, yield: collect) }
        try conversion.finish(yield: collect)
        precondition(samples.count == 1600)
        precondition(samples[800] > 15_000)
    }
}
