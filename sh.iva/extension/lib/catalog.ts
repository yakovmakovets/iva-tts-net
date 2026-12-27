// The catalog both tools share: ids, descriptions, engine. One place to add a voice.
// The full id is "<bare>.<engine>" — it pins both the voice and the engine.
export type Engine = "cloud" | "local";
export type VoiceEntry = { id: string; bare: string; engine: Engine; about: string; model?: string; wire?: string; format?: "mp3" | "pcm"; speaker?: string };
export const VOICE_CATALOG: VoiceEntry[] = [
  // Cloud (OpenRouter; a key is billed).
  { id: "eve.cloud", bare: "eve", engine: "cloud", about: "женский, бодрый, британский акцент (платный)", model: "x-ai/grok-voice-tts-1.0", wire: "eve", format: "mp3" },
  { id: "erinome.cloud", bare: "erinome", engine: "cloud", about: "женский, чёткий (платный)", model: "google/gemini-3.8-flash-tts", wire: "Erinome", format: "pcm" },
  { id: "charon.cloud", bare: "charon", engine: "cloud", about: "мужской, информативный (платный)", model: "google/gemini-3.8-flash-tts", wire: "Charon", format: "pcm" },
  { id: "iapetus.cloud", bare: "iapetus", engine: "cloud", about: "мужской, чёткий (платный)", model: "google/gemini-3.8-flash-tts", wire: "Iapetus", format: "pcm" },
  // Silero v5.5 via authenticated HTTPS. Keep the original voice IDs.
  { id: "kseniya.local", bare: "kseniya", engine: "local", about: "женский (Silero)", speaker: "kseniya" },
  { id: "xenia.local", bare: "xenia", engine: "local", about: "женский, мягкий (Silero)", speaker: "xenia" },
  { id: "eugene.local", bare: "eugene", engine: "local", about: "мужской (Silero)", speaker: "eugene" },
  { id: "aidar.local", bare: "aidar", engine: "local", about: "мужской (Silero)", speaker: "aidar" },
  { id: "baya.local", bare: "baya", engine: "local", about: "женский (Silero)", speaker: "baya" },
];
export const DEFAULT_CLOUD = "eve.cloud";
export const DEFAULT_LOCAL = "kseniya.local";
