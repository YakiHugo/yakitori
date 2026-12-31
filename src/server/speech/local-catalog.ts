export type LocalSpeechModelEntry = Readonly<{
  id: string
  name: string
  description: string
  repo: string
  revision: string
  filename: string
  sizeBytes: number
  sha256: string
  license: string
  recommended?: boolean
  zhErrorPercent?: number
  enErrorPercent?: number
  acceleratedSecondsPer30s?: number
  cpuSecondsPer30s?: number
}>

export type ResolvedDownloadMirror = "huggingface" | "hf-mirror"

export const DEFAULT_LOCAL_SPEECH_MODEL_ID = "qwen3-asr-0.6b"

// Verified GGUF artifacts for transcribe-cpp v0.6.0 (exact revisions and
// SHA-256 digests matching @handy-computer/models 0.5.0).
export const LOCAL_SPEECH_MODELS: readonly LocalSpeechModelEntry[] = [
  {
    id: "qwen3-asr-0.6b",
    name: "Qwen3-ASR 0.6B",
    description: "Best balance for Chinese, English, and mixed code-switching",
    repo: "handy-computer/Qwen3-ASR-0.6B-gguf",
    revision: "e4e16599b900eb0cb36e524514756bb92eb092b7",
    filename: "Qwen3-ASR-0.6B-Q8_0.gguf",
    sizeBytes: 850423456,
    sha256: "f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8",
    license: "apache-2.0",
    recommended: true,
    zhErrorPercent: 7.57,
    enErrorPercent: 4.23,
    acceleratedSecondsPer30s: 3.09,
    cpuSecondsPer30s: 5.67,
  },
  {
    id: "fun-asr-mlt-nano",
    name: "Fun-ASR-MLT-Nano",
    description: "Strong Mandarin and Asian multilingual recognition",
    repo: "handy-computer/Fun-ASR-MLT-Nano-2512-gguf",
    revision: "0b8f9c7bc545a219658aeb1dd4eeaa55d1cf89f3",
    filename: "Fun-ASR-MLT-Nano-2512-Q8_0.gguf",
    sizeBytes: 891271232,
    sha256: "d12476d8d9f2baa0ebf738fa955fa05ed33a654f1567289033a810c45d9d9002",
    license: "other",
    zhErrorPercent: 7.33,
    enErrorPercent: 5.02,
    acceleratedSecondsPer30s: 3.4,
    cpuSecondsPer30s: 5.48,
  },
  {
    id: "sensevoice-small",
    name: "SenseVoice Small",
    description: "Lightweight and fastest local Chinese/English model",
    repo: "handy-computer/SenseVoiceSmall-gguf",
    revision: "4a08b8e900b838a977e32eb08d5d0697d6e72ba04",
    filename: "SenseVoiceSmall-Q8_0.gguf",
    sizeBytes: 252684608,
    sha256: "6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29",
    license: "other",
    zhErrorPercent: 10.12,
    enErrorPercent: 7.14,
    acceleratedSecondsPer30s: 1.08,
    cpuSecondsPer30s: 1.52,
  },
  {
    id: "qwen3-asr-1.7b",
    name: "Qwen3-ASR 1.7B",
    description: "Highest accuracy for Chinese and English",
    repo: "handy-computer/Qwen3-ASR-1.7B-gguf",
    revision: "92282af1610a2db19d66f2bef1e260f5deca782d",
    filename: "Qwen3-ASR-1.7B-Q8_0.gguf",
    sizeBytes: 2185030624,
    sha256: "9a0d81792dfea2d5f278b8a63deb3ea6e02139ce42c2301f32ea19c4f77526b7",
    license: "apache-2.0",
    zhErrorPercent: 7.14,
    enErrorPercent: 3.23,
    acceleratedSecondsPer30s: 7.34,
    cpuSecondsPer30s: 12.15,
  },
  {
    id: "whisper-large-v3-turbo",
    name: "Whisper Large v3 Turbo",
    description: "Broad multilingual Whisper turbo model",
    repo: "handy-computer/whisper-large-v3-turbo-gguf",
    revision: "18ada752005f5fddef499256f9a458d0b37a203a",
    filename: "whisper-large-v3-turbo-Q8_0.gguf",
    sizeBytes: 886381728,
    sha256: "257aa7ec9121c22c167d5e2c49e3e76b4ba0e6e27ebc13074eba0a80f8190220",
    license: "mit",
    zhErrorPercent: 8.5,
    enErrorPercent: 4.38,
    acceleratedSecondsPer30s: 9.69,
    cpuSecondsPer30s: 20.98,
  },
]

export function findLocalSpeechModel(
  modelId: string,
  catalog: readonly LocalSpeechModelEntry[] = LOCAL_SPEECH_MODELS,
): LocalSpeechModelEntry | undefined {
  return catalog.find((entry) => entry.id === modelId)
}

export function buildModelDownloadUrl(
  model: LocalSpeechModelEntry,
  mirror: ResolvedDownloadMirror,
): string {
  const origin =
    mirror === "hf-mirror" ? "https://hf-mirror.com" : "https://huggingface.co"
  return `${origin}/${model.repo}/resolve/${model.revision}/${model.filename}`
}
