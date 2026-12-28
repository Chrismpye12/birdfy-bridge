// The Apple Home side: one bridge that holds a camera (with a motion sensor) for each Birdfy lens.
import { createSocket } from "node:dgram";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  Accessory, AccessoryEventTypes, Bridge, CameraController, Categories, Characteristic, H264Level, H264Profile,
  HAPStorage, MDNSAdvertiser, Service, SRTPCryptoSuites, uuid,
} from "@homebridge/hap-nodejs";
import { BirdfyAuthError } from "./birdfy-api.js";
import { log } from "./log.js";
import { blankFrame, Encoder, format, frameToJpeg, LiveSource, photoToFrame, resizeJpeg, srtpOutput } from "./video.js";

const PROFILES = { [H264Profile.BASELINE]: "baseline", [H264Profile.MAIN]: "main", [H264Profile.HIGH]: "high" };
const LEVELS = { [H264Level.LEVEL3_1]: "3.1", [H264Level.LEVEL3_2]: "3.2", [H264Level.LEVEL4_0]: "4.0" };
const RESOLUTIONS = [
  [1920, 1080, 30], [1280, 720, 30], [640, 480, 30], [640, 360, 30], [480, 360, 30], [480, 270, 30], [320, 240, 30], [320, 240, 15], [320, 180, 30],
];
const MOTION_MS = 10_000;
const MAX_NETWORK_VIEWERS = 4;
const MAX_ANIMALS = 80; // Apple allows 100 services in one accessory

export class HomeCamera {
  constructor({ api, device, sensor, ffmpeg, config, peerOptions }) {
    Object.assign(this, { api, device, sensor, ffmpeg });
    this.name = device.lenses > 1 ? `${device.name} ${sensor ? "second lens" : "main lens"}` : device.name;
    // Stable, and says nothing about the serial number.
    this.id = createHash("sha256").update(`${device.serial}:${sensor}`).digest("hex").slice(0, 12);
    this.networkViewers = new Set();
    this.still = null; // newest picture, as a JPEG
    this.waitingFrame = blankFrame();
    this.pending = new Map();
    this.streams = new Map();
    this.source = new LiveSource({ api, device, sensor, ffmpeg, maxMinutes: config.maxLiveMinutes, peerOptions });
    this.source.onLastFrame = (frame) => frameToJpeg(ffmpeg, frame).then((jpeg) => this.setStill(jpeg)).catch(() => {});

    this.controller = new CameraController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          codec: {
            profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
            levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
          },
          resolutions: RESOLUTIONS,
        },
      },
      sensors: { motion: true },
    });
    const acc = (this.accessory = new Accessory(this.name, uuid.generate(`birdfy-home:${device.serial}:${sensor}`)));
    acc.category = Categories.IP_CAMERA;
    acc.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, "Birdfy")
      .setCharacteristic(Characteristic.Model, device.model)
      .setCharacteristic(Characteristic.SerialNumber, `${device.serial}-${sensor}`)
      .setCharacteristic(Characteristic.FirmwareRevision, /\d+(\.\d+){0,2}/.exec(device.firmware)?.[0] || "1.0");
    acc.configureController(this.controller);
  }

  async setStill(jpeg) {
    this.still = jpeg;
    this.waitingFrame = await photoToFrame(this.ffmpeg, jpeg).catch(() => this.waitingFrame);
  }

  motion() {
    const c = this.controller.motionService.getCharacteristic(Characteristic.MotionDetected);
    c.updateValue(true);
    clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => c.updateValue(false), MOTION_MS);
  }

  // --- Requests from Apple Home ---

  // Never wakes the camera: Home asks for stills all the time.
  async snapshot(width, height) {
    const jpeg = this.source.frame
      ? await frameToJpeg(this.ffmpeg, this.source.frame)
      : this.still || (this.blank ??= await frameToJpeg(this.ffmpeg, blankFrame()));
    return width && height ? resizeJpeg(this.ffmpeg, jpeg, width, height) : jpeg;
  }

  handleSnapshotRequest({ width, height }, callback) {
    this.snapshot(width, height).then((jpeg) => callback(undefined, jpeg), callback);
  }

  // --- Requests from Scrypted and Home Assistant ---

  /** Sends live video as MPEG-TS to an HTTP response for as long as it stays open. Returns false when full. */
  streamTo(res) {
    if (this.networkViewers.size >= MAX_NETWORK_VIEWERS) return false;
    log.info(`${this.name}: network stream opened`);
    const viewer = { onEnd: () => end() };
    const encoder = new Encoder({
      ffmpeg: this.ffmpeg,
      nextFrame: () => this.source.frame || this.waitingFrame,
      video: { ...format, profile: "main", level: "4.0" },
      output: ["-muxdelay", "0", "-muxpreload", "0", "-flush_packets", "1", "-f", "mpegts", "pipe:1"],
      onExit: () => end(),
    });
    const end = () => {
      if (!this.networkViewers.delete(viewer)) return;
      encoder.stop();
      this.source.remove(viewer);
      res.end();
    };
    viewer.close = end;
    this.networkViewers.add(viewer);
    res.on("close", end);
    encoder.stdout.pipe(res);
    this.source.add(viewer);
    return true;
  }

  prepareStream(req, callback) {
    // The device sends its receiver reports to this port. They tell us that somebody is still watching.
    const socket = createSocket(req.addressVersion === "ipv6" ? "udp6" : "udp4");
    const ssrc = randomInt(1, 0x7fffffff);
    let answered = false;
    socket.on("error", (err) => { if (!answered) { answered = true; callback(err); } });
    socket.bind(0, () => {
      answered = true;
      this.pending.set(req.sessionID, { req, socket, ssrc });
      const { port } = socket.address();
      callback(undefined, {
        video: { port, ssrc, srtp_key: req.video.srtp_key, srtp_salt: req.video.srtp_salt },
        // Birdfy sound isn't bridged, but Apple devices want an audio address all the same.
        audio: { port, ssrc: ssrc + 1, srtp_key: req.audio.srtp_key, srtp_salt: req.audio.srtp_salt },
      });
    });
  }

  handleStreamRequest(req, callback) {
    if (req.type === "start") this.startStream(req);
    else if (req.type === "stop") this.stopStream(req.sessionID);
    callback(); // a "reconfigure" keeps the running stream as it is
  }

  startStream({ sessionID, video }) {
    const prepared = this.pending.get(sessionID);
    if (!prepared) return;
    this.pending.delete(sessionID);
    const { req, socket, ssrc } = prepared;
    const end = (err) => {
      if (!this.streams.has(sessionID)) return;
      if (err) log.warn(`${this.name}: stream closed: ${err.message}`);
      this.stopStream(sessionID);
      this.controller.forceStopStreamingSession(sessionID);
    };
    const stream = { socket, viewer: { onEnd: end } };
    this.streams.set(sessionID, stream);
    // If the device vanishes without saying so, its reports stop; then let the camera sleep.
    const silence = Math.max(30_000, video.rtcp_interval * 5_000);
    socket.on("message", () => {
      clearTimeout(stream.silent);
      stream.silent = setTimeout(() => end(new Error("the viewer went away")), silence);
    });
    log.info(`${this.name}: view opened (${video.width}x${video.height})`);
    stream.encoder = new Encoder({
      ffmpeg: this.ffmpeg,
      nextFrame: () => this.source.frame || this.waitingFrame,
      video: {
        width: video.width, height: video.height, fps: video.fps,
        bitrate: Math.max(800, video.max_bit_rate), profile: PROFILES[video.profile] || "main", level: LEVELS[video.level] || "4.0",
      },
      output: srtpOutput({
        address: req.targetAddress, port: req.video.port, pt: video.pt, ssrc, mtu: Math.min(video.mtu || 1316, 1316),
        key: Buffer.concat([req.video.srtp_key, req.video.srtp_salt]).toString("base64"),
      }),
      onExit: end,
    });
    this.source.add(stream.viewer);
  }

  stopStream(sessionID) {
    const prepared = this.pending.get(sessionID);
    if (prepared) { this.pending.delete(sessionID); prepared.socket.close(); }
    const stream = this.streams.get(sessionID);
    if (!stream) return;
    this.streams.delete(sessionID);
    clearTimeout(stream.silent);
    stream.encoder?.stop();
    stream.socket.close();
    this.source.remove(stream.viewer);
  }

  close() {
    for (const id of [...this.streams.keys(), ...this.pending.keys()]) this.stopStream(id);
    for (const v of [...this.networkViewers]) v.close();
    clearTimeout(this.motionTimer);
    return this.source.shutDown();
  }
}

/**
 * A sensor for each kind of animal, inside the camera's own accessory so that Apple Home keeps them together.
 * Home writes its notifications itself and names the sensor in them, so a sensor called "Blue Jay" is how the animal
 * gets into the notification. They are occupancy sensors because Home ties motion sensors in a camera to the camera.
 */
export class AnimalSensors {
  constructor({ accessory, known = [], onNew }) {
    Object.assign(this, { accessory, onNew, sensors: new Map() });
    known.forEach((name) => this.add(name));
  }

  /** Apple wants names that start and end with a letter or digit, with little punctuation. */
  static cleanName(name) {
    const s = name.normalize("NFC").replace(/[\u2018\u2019`]/g, "'").replace(/[^\p{L}\p{N}' -]+/gu, " ").replace(/\s+/g, " ")
      .slice(0, 60).replace(/^[' -]+|[' -]+$/g, "");
    return s && s[0].toUpperCase() + s.slice(1);
  }

  /** Makes sure this animal has a sensor, and returns it. */
  add(animal) {
    const name = AnimalSensors.cleanName(animal), key = name.toLowerCase();
    if (!name || this.sensors.has(key)) return this.sensors.get(key);
    if (this.sensors.size >= MAX_ANIMALS) return undefined; // the camera's own motion still reports it
    const service = new Service.OccupancySensor(name, key);
    // Home takes the name of a service inside a larger accessory from ConfiguredName.
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    service.setCharacteristic(Characteristic.ConfiguredName, name);
    const sensor = { name, present: service.getCharacteristic(Characteristic.OccupancyDetected), timer: undefined };
    this.sensors.set(key, sensor);
    this.accessory.addService(service);
    return sensor;
  }

  /** `quiet` only creates the sensor, for visits from before the bridge started. */
  visit(animal, { quiet = false } = {}) {
    const before = this.sensors.size;
    const sensor = this.add(animal);
    if (this.sensors.size > before) {
      log.info(`New animal sensor in Apple Home: ${sensor.name}. Turn on its notifications in the Home app.`);
      this.onNew?.(sensor.name);
    }
    if (!sensor || quiet) return;
    sensor.present.updateValue(1);
    clearTimeout(sensor.timer);
    sensor.timer = setTimeout(() => sensor.present.updateValue(0), MOTION_MS);
  }

  close() { for (const s of this.sensors.values()) clearTimeout(s.timer); }
}

/** Watches Birdfy for new visits and passes them on as motion. */
export class VisitWatcher {
  constructor({ api, device, cameras, birdsOnly, seconds, onVisit, animals }) {
    Object.assign(this, { api, device, cameras, birdsOnly, seconds, onVisit, animals });
    this.seen = null;
  }

  async poll() {
    const counts = (e) => e.isBird || !this.birdsOnly;
    // An animal with a sensor of its own is reported there, even when the camera's motion is only for birds.
    const events = (await this.api.events(this.device.serial)).filter((e) => counts(e) || (this.animals && e.species));
    const first = this.seen === null;
    const fresh = first ? [] : events.filter((e) => !this.seen.has(e.id));
    const newest = first ? events[0] : fresh[0];
    if (newest) {
      // Fetch the photo first, so that the notification shows this visit.
      const photo = await this.api.eventPhoto(this.device.serial, newest).catch((e) => log.debug("Photo:", e.message));
      if (photo) await Promise.all(this.cameras.map((c) => c.setStill(photo)));
    }
    this.seen = new Set([...(this.seen || []), ...events.map((e) => e.id)].slice(-2000));
    if (fresh.length) {
      log.info(`${this.device.name}: new visit${fresh[0].species ? `: ${fresh[0].species}` : ""}`);
      const main = fresh.find(counts);
      if (main) {
        this.cameras[0].motion();
        this.onVisit?.({ camera: this.cameras[0].id, species: main.species });
      }
    }
    if (this.animals) {
      for (const name of new Set((first ? events : fresh).map((e) => e.species).filter(Boolean))) this.animals.visit(name, { quiet: first });
    }
    return fresh.length;
  }

  start() {
    const loop = async () => {
      let wait = this.seconds * 1000;
      try { await this.poll(); } catch (err) {
        log.warn(`${this.device.name}: ${err.message}`);
        wait = err instanceof BirdfyAuthError ? 3_600_000 : Math.max(wait, 120_000);
      }
      if (!this.stopped) this.timer = setTimeout(loop, wait);
    };
    loop();
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }
}

export const newPairing = () => {
  const mac = randomBytes(6);
  mac[0] = (mac[0] | 2) & 0xfe;
  let digits;
  // Apple doesn't allow simple codes such as 11111111 or 12345678.
  do digits = String(randomInt(0, 100_000_000)).padStart(8, "0");
  while (/^(\d)\1{7}$/.test(digits) || ["12345678", "87654321"].includes(digits));
  return {
    username: mac.toString("hex").toUpperCase().match(/../g).join(":"),
    pincode: `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`,
    setupID: Array.from({ length: 4 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789"[randomInt(34)]).join(""),
  };
};

export async function startBridge({ api, config, ffmpeg, storage, peerOptions, bind, homekit = true }) {
  HAPStorage.setCustomStoragePath(storage);
  const bridge = new Bridge("Birdfy Bridge", uuid.generate(`birdfy-home:${config.pairing.username}`));
  bridge.getService(Service.AccessoryInformation)
    .setCharacteristic(Characteristic.Manufacturer, "Birdfy Home")
    .setCharacteristic(Characteristic.Model, "Birdfy Bridge")
    .setCharacteristic(Characteristic.SerialNumber, config.pairing.username.replaceAll(":", ""));
  const cameras = [], watchers = [], visits = new EventEmitter().setMaxListeners(50);
  for (const device of config.devices) {
    const own = Array.from({ length: device.lenses }, (_, sensor) => new HomeCamera({ api, device, sensor, ffmpeg, config, peerOptions }));
    own.forEach((c) => bridge.addBridgedAccessory(c.accessory));
    cameras.push(...own);
    const { id, accessory } = own[0];
    const animals = homekit && config.animalSensors
      ? new AnimalSensors({ accessory, known: config.animals?.[id], onNew: (name) => config.onNewAnimal?.(id, name) }) : undefined;
    watchers.push(new VisitWatcher({ api, device, cameras: own, birdsOnly: config.birdsOnly, seconds: config.pollSeconds, animals, onVisit: (v) => visits.emit("visit", v) }));
  }
  bridge.on(AccessoryEventTypes.PAIRED, () => log.info("Added to Apple Home"));
  bridge.on(AccessoryEventTypes.UNPAIRED, () => log.info("Removed from Apple Home"));
  if (homekit) await bridge.publish({ ...config.pairing, port: config.port, category: Categories.BRIDGE, advertiser: MDNSAdvertiser.CIAO, bind });
  watchers.forEach((w) => w.start());
  log.info(`Bridge is running with ${cameras.length} camera${cameras.length === 1 ? "" : "s"}`);
  return {
    bridge, cameras, watchers, visits,
    async close() {
      watchers.forEach((w) => w.stop());
      watchers.forEach((w) => w.animals?.close());
      await Promise.all(cameras.map((c) => c.close()));
      if (homekit) await bridge.unpublish();
    },
  };
}
