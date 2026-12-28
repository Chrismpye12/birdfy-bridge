// Start-up inside the Home Assistant app. Options come from Home Assistant; everything else is kept in /data.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BirdfyApi, BirdfyAuthError, hashPassword } from "./birdfy-api.js";
import { newPairing, startBridge } from "./bridge.js";
import { DEFAULTS } from "./config.js";
import { log } from "./log.js";
import { API_PORT, apiServer, listen, PAGE_PORT, pageServer } from "./server.js";
import { format, SMALL } from "./video.js";

const DATA = process.env.BIRDFY_DATA_DIR || "/data";
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(join(DATA, name), "utf8")); } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
};
const options = readJson("options.json", {});
const state = readJson("state.json", null) || { udid: randomUUID(), key: randomBytes(18).toString("base64url"), pairing: newPairing(), devices: [] };
const saveState = () => {
  writeFileSync(join(DATA, "state.json.new"), JSON.stringify(state), { mode: 0o600 });
  renameSync(join(DATA, "state.json.new"), join(DATA, "state.json"));
};
saveState();
if (options.quality !== "1080p") Object.assign(format, SMALL);

const homekit = options.homekit !== false;
let running, problem;
const current = () => ({ running, problem, key: state.key, homekit, pincode: state.pairing.pincode });
const servers = [
  await listen(apiServer({ key: state.key, current }), API_PORT),
  await listen(pageServer({ current }), PAGE_PORT),
];

let closing = false;
async function quit() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), 8000).unref();
  await running?.close().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections(); s.close(); });
  process.exit(0);
}
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

async function start() {
  if (!options.email || !options.password) {
    problem = "Enter your Birdfy email and password on the Configuration tab, then restart the app.";
    return log.warn(problem);
  }
  const api = new BirdfyApi({ email: options.email, passwordHash: hashPassword(options.password), udid: state.udid });
  for (;;) {
    try {
      const devices = await api.devices();
      if (!devices.length) throw new BirdfyAuthError("This Birdfy account has no cameras. Share the camera with it in the Birdfy app, then restart this app.");
      state.devices = devices;
      saveState();
      problem = undefined;
      break;
    } catch (err) {
      problem = err.message;
      log.warn(err.message);
      // Known cameras stay in Apple Home, with their rooms and names, while Birdfy can't be reached.
      if (state.devices.length) break;
      if (err instanceof BirdfyAuthError) return; // trying again won't help
      await new Promise((r) => setTimeout(r, 60_000));
    }
  }
  mkdirSync(join(DATA, "homekit"), { recursive: true, mode: 0o700 });
  running = await startBridge({
    api, homekit, ffmpeg: process.env.FFMPEG || "/usr/bin/ffmpeg", storage: join(DATA, "homekit"),
    config: {
      ...DEFAULTS, devices: state.devices, pairing: state.pairing, birdsOnly: options.birds_only !== false,
      pollSeconds: Math.max(30, options.poll_seconds || 60), maxLiveMinutes: options.max_live_minutes || 10,
      animalSensors: options.animal_sensors === true, animals: state.animals,
      // Remembered for each camera, so that the sensors keep their settings in Apple Home.
      onNewAnimal: (camera, name) => {
        state.animals = { ...state.animals, [camera]: [...(state.animals?.[camera] || []), name] };
        saveState();
      },
    },
  });
  for (const d of state.devices) log.info(`Camera: ${d.name} (${d.productCode || d.model})`);
}
await start();
