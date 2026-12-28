#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { BirdfyApi, BirdfyAuthError, hashPassword } from "./birdfy-api.js";
import { DEFAULTS, deleteSecret, findFfmpeg, HOME, loadConfig, loadSecret, saveConfig, saveSecret, STORAGE } from "./config.js";
import { log } from "./log.js";

async function ask(question, hidden = false) {
  let mute = false;
  const output = new Writable({ write(chunk, _e, done) { if (!mute) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  const answer = rl.question(question);
  mute = hidden;
  const value = await answer;
  rl.close();
  if (hidden) process.stdout.write("\n");
  return value;
}

function connect(config) {
  const passwordHash = loadSecret(config.email);
  if (!passwordHash) throw new Error("No saved Birdfy sign-in; run setup again");
  return new BirdfyApi({ email: config.email, passwordHash, udid: config.udid });
}

function requireConfig() {
  const config = loadConfig();
  if (!config) throw new Error("Not set up yet; run install.sh");
  return config;
}

async function setup() {
  const { newPairing } = await import("./bridge.js");
  findFfmpeg();
  const old = loadConfig();
  console.log("\nSign in to Birdfy. The password goes only to Birdfy; a hash of it is kept in your macOS Keychain.\n");
  const email = (await ask(`Birdfy email${old ? ` [${old.email}]` : ""}: `)).trim().toLowerCase() || old?.email || "";
  const passwordHash = hashPassword(await ask("Birdfy password (hidden): ", true));
  const udid = old?.udid || randomUUID();
  const api = new BirdfyApi({ email, passwordHash, udid });
  const devices = await api.devices();
  if (!devices.length) throw new Error("Signed in, but this account has no cameras. Share the camera with it in the Birdfy app first");
  saveSecret(email, passwordHash);
  if (old && old.email !== email) deleteSecret(old.email);
  saveConfig({ ...DEFAULTS, ...old, email, udid, devices, pairing: old?.pairing || newPairing() });
  console.log(`\nFound ${devices.length} camera${devices.length === 1 ? "" : "s"}:`);
  for (const d of devices) console.log(`  - ${d.name} (${d.productCode || d.model})`);
}

async function pair() {
  const { pairing } = requireConfig();
  const [{ Accessory, Categories, uuid }, { default: qr }] = await Promise.all([import("@homebridge/hap-nodejs"), import("qrcode-terminal")]);
  const a = new Accessory("Birdfy Bridge", uuid.generate("qr"));
  a._accessoryInfo = { category: Categories.BRIDGE, pincode: pairing.pincode, setupID: pairing.setupID };
  qr.generate(a.setupURI(), { small: true });
  console.log(`\nIn the Home app: + > Add Accessory, then scan this code or enter ${pairing.pincode}`);
  console.log("Home says it is an uncertified accessory; choose Add Anyway.\n");
}

async function run() {
  const config = requireConfig();
  const { startBridge } = await import("./bridge.js");
  const bridge = await startBridge({ api: connect(config), config, ffmpeg: findFfmpeg(), storage: STORAGE });
  let closing = false;
  const quit = async () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), 4000).unref();
    await bridge.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}

// Opens the live view of every lens once and saves a picture from it.
async function test() {
  const config = requireConfig();
  const api = connect(config);
  const ffmpeg = findFfmpeg();
  const { frameToJpeg, LiveSource } = await import("./video.js");
  let failed = false;
  for (const device of config.devices) {
    for (let sensor = 0; sensor < device.lenses; sensor++) {
      const source = new LiveSource({ api, device, sensor, ffmpeg, maxMinutes: 1 });
      const label = `${device.name}${device.lenses > 1 ? `, lens ${sensor + 1}` : ""}`;
      try {
        await new Promise((resolve, reject) => {
          source.add({ onEnd: (e) => reject(e || new Error("ended")) });
          const t = setInterval(() => { if (source.frame) { clearInterval(t); setTimeout(resolve, 1500); } }, 100);
        });
        const file = join(HOME, `test-${device.productCode || "camera"}-${sensor + 1}.jpg`);
        writeFileSync(file, await frameToJpeg(ffmpeg, source.frame));
        console.log(`OK      ${label}: live picture saved to ${file}`);
      } catch (err) {
        failed = true;
        console.log(`FAILED  ${label}: ${err.message}`);
      }
      await source.shutDown();
    }
  }
  process.exit(failed ? 1 : 0);
}

function forget() {
  const config = loadConfig();
  if (config) deleteSecret(config.email);
}

const commands = { setup, run, pair, test, forget };
const command = commands[process.argv[2]];
if (!command) {
  console.log("Usage: birdfy-home setup | pair | test | run");
  process.exit(2);
}
try { await command(); } catch (err) {
  if (process.argv[2] === "run") log.warn(err.message);
  else console.error(`\n${err.message}`);
  process.exit(err instanceof BirdfyAuthError ? 3 : 1);
}
