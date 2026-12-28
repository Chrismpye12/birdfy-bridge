// Settings live in ~/Library/Application Support/BirdfyHome; the password hash lives in the macOS Keychain.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.BIRDFY_HOME_DIR || join(homedir(), "Library/Application Support/BirdfyHome");
export const STORAGE = join(HOME, "homekit");
const FILE = join(HOME, "config.json");
const SERVICE = "BirdfyHome";

export const DEFAULTS = { port: 47128, pollSeconds: 60, birdsOnly: true, maxLiveMinutes: 10 };

export function loadConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(FILE, "utf8")) }; } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`Can't read ${FILE}: ${err.message}`);
  }
}

export function saveConfig(config) {
  mkdirSync(STORAGE, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700);
  writeFileSync(`${FILE}.new`, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(`${FILE}.new`, FILE);
}

export function saveSecret(email, hash) {
  if (!/^[^\s"'\\]+@[^\s"'\\]+$/.test(email) || !/^[0-9a-f]{32}$/.test(hash)) throw new Error("That doesn't look like an email address");
  // Through stdin, so that the value never shows up in the process list.
  execFileSync("/usr/bin/security", ["-i"], {
    input: `add-generic-password -U -s ${SERVICE} -a "${email}" -w ${hash}\n`, stdio: ["pipe", "ignore", "pipe"],
  });
  if (loadSecret(email) !== hash) throw new Error("The macOS Keychain didn't save the sign-in");
}

export function loadSecret(email) {
  try {
    return execFileSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", email, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch { return null; }
}

export function deleteSecret(email) {
  try { execFileSync("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", email], { stdio: "ignore" }); } catch { /* none saved */ }
}

export function findFfmpeg() {
  for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    try { execFileSync(p, ["-version"], { stdio: "ignore" }); return p; } catch { /* next */ }
  }
  throw new Error("ffmpeg is missing. Install it with: brew install ffmpeg");
}
