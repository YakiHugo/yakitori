#if compiler(>=6.2)
import AVFoundation
import Speech

@available(macOS 26, *)
@MainActor func installedDictation(
    _ locale: Locale, _ context: [String], _ inputFormat: AVAudioFormat,
    _ update: @escaping @MainActor (RecognitionUpdate) -> Void
) async throws -> Recognition? {
    if locale.language.languageCode == .chinese, SpeechTranscriber.isAvailable,
       let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
        // The editors show a waveform during capture. Let the model use the whole
        // phrase for mixed Chinese/English speech instead of requesting fast results.
        let transcriber = SpeechTranscriber(locale: supported, preset: .transcription)
        try await ensureAssetsInstalled(for: transcriber)
        if await SpeechTranscriber.installedLocales.contains(supported) {
            try Task.checkCancellation()
            do {
                return try await analyze(transcriber, context, inputFormat, update) {
                    DictationVocabulary.formatChinese(String($0.text.characters))
                }
            } catch {
                // Only fall back during preparation, before any audio has been consumed.
                try Task.checkCancellation()
            }
        }
    }
    guard let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
    let transcriber = DictationTranscriber(locale: supported, preset: .progressiveLongDictation)
    try await ensureAssetsInstalled(for: transcriber)
    guard await DictationTranscriber.installedLocales.contains(supported) else { return nil }
    try Task.checkCancellation()
    return try await analyze(transcriber, context, inputFormat, update) { String($0.text.characters) }
}

@available(macOS 26, *)
@MainActor private func ensureAssetsInstalled(for module: any SpeechModule) async throws {
    try Task.checkCancellation()
    guard await AssetInventory.status(forModules: [module]) == .supported else { return }
    try Task.checkCancellation()
    do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
            try Task.checkCancellation()
            try await request.downloadAndInstall()
        }
    } catch {
        // Offline or restricted environments cannot download new assets; preserve
        // system-installed locales and legacy dictation fallback without failing.
        try Task.checkCancellation()
    }
}

@available(macOS 26, *)
@MainActor private func analyze<Transcriber: SpeechModule>(
    _ transcriber: Transcriber, _ context: [String], _ inputFormat: AVAudioFormat,
    _ update: @escaping @MainActor (RecognitionUpdate) -> Void,
    text: @escaping (Transcriber.Result) -> String
) async throws -> Recognition {
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: inputFormat) else {
        throw SpeechFailure("recognition_failed", "No compatible dictation audio format is available.")
    }
    let conversion = try DictationAudioConverter(from: inputFormat, to: format)
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let hints = AnalysisContext()
    hints.contextualStrings[.general] = context
    try await analyzer.setContext(hints)
    try await analyzer.prepareToAnalyze(in: format)
    try Task.checkCancellation()
    // Bound retained PCM when analysis stalls. Overflow ends the session visibly
    // so an apparent transcript can never silently omit a stretch of audio.
    let (input, writer) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingOldest(64))
    try await analyzer.start(inputSequence: input)
    let results = Task {
        do {
            var transcript = DictationTranscript()
            for try await result in transcriber.results {
                try Task.checkCancellation()
                transcript.apply(text(result), over: result.range, finalizedThrough: result.resultsFinalizationTime)
                update(.transcript(transcript.final, transcript.volatile))
            }
            try Task.checkCancellation()
            update(.transcript(transcript.final + transcript.volatile, ""))
            update(.finished)
        } catch { if !Task.isCancelled { update(.failed(error)) } }
    }
    let yield: (AVAudioPCMBuffer) throws -> Void = { buffer in
        if case .dropped = writer.yield(AnalyzerInput(buffer: buffer)) {
            throw SpeechFailure("recognition_failed", "The speech recognizer could not keep up with the microphone.")
        }
    }
    return Recognition(append: { try conversion.append($0, yield: yield) }, finish: {
        do { try conversion.finish(yield: yield) }
        catch { update(.failed(error)); return }
        writer.finish()
        Task {
            do { try await analyzer.finalizeAndFinishThroughEndOfInput() }
            catch { update(.failed(error)) }
        }
    }, cancel: {
        results.cancel()
        writer.finish()
        Task { await analyzer.cancelAndFinishNow() }
    })
}
#endif

import CoreMedia

struct DictationTranscript {
    private var pending: [(range: CMTimeRange, text: String)] = []
    private(set) var final = ""
    var volatile: String { pending.map(\.text).joined() }

    mutating func apply(_ text: String, over range: CMTimeRange, finalizedThrough time: CMTime) {
        // Finalization can advance over previous volatile phrases without reissuing them.
        pending.removeAll { $0.range.start == range.start || $0.range.intersection(range).duration > .zero }
        if !text.isEmpty {
            pending.append((range, text))
            pending.sort { $0.range.start < $1.range.start }
        }
        let committed = pending.prefix { $0.range.end <= time }
        final += committed.map(\.text).joined()
        pending.removeFirst(committed.count)
    }
}
