---
name: iva-tts-net
description: Load before synthesizing, drafting, sending, or checking voice messages.
---
Use `iva_tts_net__status {}` for guidance, voices, and configured route labels. It never checks delivery or tests servers.

## Spoken numbers before synthesis or approval
- Spell out every number and unit in `text` in the spoken language before approval or synthesis.
- Preserve signs, decimal precision, leading zeros, and both endpoints of ranges (e.g., `23,8 °C` -> `двадцать три целых восемь десятых градуса Цельсия`, `55 %` -> `пятьдесят пять процентов`, `-4,5 °C` -> `минус четыре целых пять десятых градуса Цельсия`, `007` -> `ноль ноль семь`).
- Verify every value leaves no bare digits in `text`. Keep expanded text <= 8,000 characters.
- Preserve literal introductions and IDs exactly. Never silently edit approved text.

## Separate capabilities
1. **Synthesis (`iva_tts_net__synthesize`)**: produces a validated private Ogg/Opus artifact and returns an opaque `audioHandle` (NOT a `file_path`), `encoding`, `bytes`, `durationSeconds`, `provider`, `serviceName`, `serverId` (`serverIdKnown`), `model`, `voice`, and `expiresAt`. No Telegram traffic, no progress messages, no delivery job, no approval prompt. An audio handle grants NO right to send (`sendAuthorized: false`). For background helper synthesis, call `iva_tts_net__synthesize` from the owner's private chat with `background: true` (the plugin creates the scoped helper job `iva_tts_net:synthesize:<taskId>` with `textSha256`, the matching `synthesis_grants` row, and a closed `synthesis_jobs` entry — never writing plaintext to `helpers.json`). The helper executes `iva_tts_net__synthesize { taskId }`, plaintext is scrubbed on completion/failure/expiry, and the original owner retrieves the owner-scoped `audioHandle` via `iva_tts_net__synthesize { taskId }` without auto-sending.
2. **Authorized delivery (`iva_tts_net__speak` vs host `telegram_deliver`)**:
   - `iva_tts_net__speak` handles ordinary `source=previous` / `source=new` ("Озвучь") replies (including reusing a verified `audioHandle` without paid re-synthesis) and plugin-managed delegated sends (`recipient`, `text`, optional `intro`, optional `audioHandle`, optional `background=true`). Plugin-local `recipient="me"` routes **ONLY** to the owner's private IVA bot chat. Authorized plugin delivery helpers pass only `operation` from `may=iva_tts_net:send:<id>`.
   - Host `telegram_deliver` handles route-bound delivery to `destination="saved_messages"` (personal Telegram userbot; accepts «Избранное» / "Saved Messages" in either language) or `destination="iva_bot_chat"`, and accepts the opaque `audioHandle` returned by `iva_tts_net__synthesize`. Public workflow: call `telegram_deliver { action: "prepare", destination, kind, text/introText/audioHandle, background? }` → wait for the owner's confirmation button → call `action: "deliver"` with the returned `operationKey` (or let the spawned background helper execute it).
   - NEVER translate natural-language "send to self", "в Избранное", or "Send to Saved Messages" into `iva_tts_net__speak { recipient: "me" }`.
   - When `audioHandle` is supplied to `iva_tts_net__speak`, omit `voice` unless intentionally verifying against the synthesized voice (mismatched explicit `voice` is rejected with `ARTIFACT_INVALID` without paid regeneration).
   - Filter servers (`cost`, `scope`, `access`) only on request. Never retry paid synthesis after a delivery error.
3. **Status lookup**:
   - `iva_tts_net__status {}` is guidance only (`deliveryChecked: false`).
   - `iva_tts_net__status { operation: "<32 hex>" }` reads the plugin delivery receipt. `HELPER_SCOPE` applies only to delivery permissions and does not diagnose synthesis failures.
   - `telegram_deliver { action: "status", operationKey: "<key>" }` reads host route-bound per-part delivery status without mutating disk (distinguishes `state_damaged`/`state_missing` from `not_found`).
   - On `uncertain`, `partial`, or `storage_error`, verify manually on the original route before retrying. Report Silero's `serverId` when `serverIdKnown` is true, or OpenRouter's `provider` and `model`. Never invent IDs from `serviceName`. Only a verified Telegram `messageId` confirms delivery.
