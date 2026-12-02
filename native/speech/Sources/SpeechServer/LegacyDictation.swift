import Speech

@MainActor func legacyDictation(
    _ locale: Locale, _ context: [String], _ update: @escaping @MainActor (RecognitionUpdate) -> Void
) async throws -> Recognition {
    try Task.checkCancellation()
    // The initializer may substitute the keyboard language for an unsupported locale.
    guard let recognizer = SFSpeechRecognizer(locale: locale),
          recognizer.locale.language.maximalIdentifier == locale.language.maximalIdentifier,
          recognizer.supportsOnDeviceRecognition else {
        throw SpeechFailure("locale_unavailable", "On-device dictation is unavailable for \(locale.identifier).")
    }
    let permission = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    try Task.checkCancellation()
    guard permission == .authorized else {
        throw SpeechFailure("speech_denied", "Allow Yakitori Speech to use speech recognition in System Settings.")
    }
    guard recognizer.isAvailable else {
        throw SpeechFailure("recognition_failed", "The speech recognizer is currently unavailable.")
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    request.contextualStrings = context
    request.taskHint = .dictation
    recognizer.queue = .main
    let task = recognizer.recognitionTask(with: request) { result, error in
        if let result {
            let text = result.bestTranscription.formattedString
            update(result.isFinal ? .transcript(text, "") : .transcript("", text))
            if result.isFinal { update(.finished); return }
        }
        if let error { update(.failed(error)) }
    }
    return Recognition(append: request.append, finish: request.endAudio, cancel: {
        task.cancel()
        withExtendedLifetime(recognizer) {}
    })
}
