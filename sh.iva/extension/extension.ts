import { defineExtension } from "eve/extension";
import { ARTIFACT_HANDLE_RE, readAuthorizedArtifact, startArtifactLifecycle } from "./lib/artifacts.ts";
import { currentMode } from "./lib/mode.ts";
import { dataDir } from "./lib/voice.ts";

// Run previous-boot + periodic expiry cleanup on extension load (skipped during update health probes).
startArtifactLifecycle(dataDir());

export default Object.assign(defineExtension(), {
  mediaArtifactResolver(req: {
    readonly handle: string;
    readonly owner: string;
    readonly scopeKind: "owner" | "helper";
    readonly scopeId: string;
    readonly expectedSha256?: string;
    readonly expectedVoice?: string;
    readonly expectedText?: string;
    readonly trustedTransferFrom?: { readonly scopeKind: "owner"; readonly scopeId: string };
  }) {
    if (!ARTIFACT_HANDLE_RE.test(req.handle)) return null;
    const { audio, meta } = readAuthorizedArtifact(dataDir(), req.handle, {
      owner: req.owner,
      scopeKind: req.scopeKind,
      scopeId: req.scopeId,
      expectedSha256: req.expectedSha256,
      expectedVoice: req.expectedVoice,
      expectedText: req.expectedText,
      trustedTransferFrom: req.trustedTransferFrom,
    });
    return {
      audio,
      sha256: meta.sha256,
      bytes: meta.bytes,
      encoding: meta.encoding,
      durationSeconds: meta.durationSec,
      provider: meta.provider,
      serviceName: meta.serviceName,
      serverId: meta.serverId,
      model: meta.model,
      voice: meta.voice,
      textSha256: meta.textSha256,
      expiresAt: new Date(meta.expires).toISOString(),
    };
  },
  responseStyleHint({ turnKind }: { turnKind: string }) {
    const guide =
      "Перед озвучкой загрузи навык iva-tts-net. До подтверждения и синтеза запиши все числа в text словами, сохрани точность, знак, ведущие нули и единицы. " +
      "Синтез без отправки: iva_tts_net__synthesize (audioHandle не путь и не право отправки). Справка: iva_tts_net__status {}. Квитанция плагина: status с operation (32 hex). ";
    if (turnKind === "helper")
      return (
        guide +
        "Для доставки плагина при may=iva_tts_net:send:<id> вызови iva_tts_net__speak с operation=<id>; для Saved Messages хоста используй telegram_deliver. HELPER_SCOPE не диагностирует синтез. " +
        "Иначе верни черновик основной Иве. Отчитайся: получатель, статус, ID или code, error, next. Не отправляй отчёт сам."
      );
    if (turnKind !== "chat") return "";
    const orders =
      "Для чата бота Ивы и «Озвучь» — iva_tts_net__speak; для Saved Messages хоста — telegram_deliver (prepare → кнопка → deliver/helper, с audioHandle). Не создавай helper вручную. При pending жди кнопку владельца. " +
      "Для «Озвучь» — source=previous, нового ответа — new. Без просьбы фильтры не задавай. ";
    return (
      guide +
      orders +
      (currentMode() === "voice"
        ? "Владелец выбрал голосовые ответы."
        : 'Владелец предпочитает текстовые ответы. От 600 знаков уместна <tg-button-row><tg-button type="callback_data" data="Озвучь">🔊 Озвучить</tg-button></tg-button-row>.')
    );
  },
});
