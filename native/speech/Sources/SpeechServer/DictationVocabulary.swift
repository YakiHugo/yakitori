import Foundation

enum DictationVocabulary {
    // Keep common English words such as "react" out of the recognizer's hints.
    // Biasing the decoder towards them can change the surrounding words too.
    private static let names = [
        "Yakitori", "Codex", "Claude Code", "ChatGPT", "OpenAI", "Gemini", "GitHub",
        "TypeScript", "JavaScript", "WebSocket", "SQLite", "pnpm"
    ]

    static func hints(for context: [String]) -> [String] {
        // SFSpeechRecognitionRequest recommends at most 100 short phrases.
        // Give the editor's file and skill names first claim on that budget.
        var seen = Set<String>()
        var hints: [String] = []
        for phrase in context + names {
            let term = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
            if !term.isEmpty && seen.insert(term.lowercased()).inserted {
                hints.append(term)
                if hints.count == 100 { break }
            }
        }
        return hints
    }

    private static let spellings = Dictionary(uniqueKeysWithValues: (names + [
        "React", "Python", "Swift", "Electron", "macOS", "Git", "JSON", "API", "MCP", "ACP", "UI"
    ]).map { ($0.lowercased(), $0) })

    static func formatChinese(_ text: String) -> String {
        // SpeechTranscriber can return " react组件 ，". Match the entire ASCII
        // phrase so "pnpm add react", "react-dom" and "src/react.ts" stay intact.
        text.replacing(#/ +([，。？！；：、])/#) { $0.output.1 }
            .replacing(#/([!-~]+(?: +[!-~]+)*)(\p{Han})?/#) { match in
                let (original, word, next) = match.output
                guard let spelling = spellings[word.lowercased()] else { return String(original) }
                return spelling + (next.map { " " + $0 } ?? "")
            }
    }
}
