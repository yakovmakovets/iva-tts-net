import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = () => join(process.env.ASSISTANT_DATA_DIR || "data", "plugin-data", "iva-tts-net");

export function currentMode(): "voice" | "text" {
  try {
    if (readFileSync(join(dataDir(), "mode"), "utf8").trim() === "voice") return "voice";
  } catch { /* First use defaults to text. */ }
  return "text";
}

export function saveMode(mode: "voice" | "text") {
  if (mode === currentMode()) return;
  const dir = dataDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, "mode");
  const tmp = join(dir, `.mode.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, mode + "\n", { mode: 0o600 });
  renameSync(tmp, target);
}
