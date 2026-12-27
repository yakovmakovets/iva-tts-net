// Dynamic instruction: tells the model which reply mode (text/voice) is active in
// this turn. The mode file is written by hooks/mode-watcher.ts from the owner's
// phrases; reading it each turn makes the switch instant, with no restart.
import { defineDynamic, defineInstructions } from "eve/instructions";
import { currentMode } from "../lib/mode.ts";

const VOICE_MD = `## Голосовой режим (включён владельцем)
Перед подготовкой озвучки загрузи навык iva-tts-net. Запиши числа в text словами с сохранением точности и единиц измерения. Каждый финальный ответ отправляй через iva_tts_net__speak в разговорной форме без таблиц, ссылок и разметки. Для одного голосового используй не более 8000 знаков. Для поручений и отчётов помощника применяй правила отправки по поручению. При unavailable остановись без повторов. После успешной доставки заверши ответ ровно строкой <!-- iva:silent -->. По просьбе владельца в том же сообщении ответь текстом.`;

const TEXT_MD = `## Текстовый режим
По умолчанию отвечай текстом. В длинном ответе предложи кнопку «Озвучить» по инструкции плагина. Отправляй голосовое по явной разовой просьбе. Запросы «Озвучь», «Голос …», «Смени голос» сохраняют текущий режим.`;

export default defineDynamic({
  events: {
    // turn.started — re-read each turn: a toggle must apply from the very next reply.
    "turn.started": () =>
      defineInstructions({ content: currentMode() === "voice" ? VOICE_MD : TEXT_MD, role: "user" }),
  },
});
