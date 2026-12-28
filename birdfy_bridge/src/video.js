// Video plumbing around ffmpeg.
//
//   Birdfy RTP -> Annex B -> ffmpeg (decode) -> latest raw frame -> ffmpeg (encode, SRTP) -> Apple device
//
// Each viewer gets a steady stream from the first moment: the last bird photo while the camera wakes up,
// then live frames. Without that, Apple Home gives up before a sleeping camera answers.
import { spawn } from "node:child_process";
import { H264Assembler } from "./h264.js";
import { createSession } from "./live.js";
import { log } from "./log.js";

/** The picture everything passes through. Set it once, before the first camera is made. */
export const format = { width: 1920, height: 1080, fps: 20, preset: "veryfast", bitrate: 4500 };
export const SMALL = { width: 1280, height: 720, fps: 15, preset: "ultrafast", bitrate: 2500 }; // light enough for a Raspberry Pi
const frameBytes = () => (format.width * format.height * 3) / 2;
const raw = () => ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${format.width}x${format.height}`];
const FIT = (w, h) => `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
const LINGER_MS = 5_000; // keep the camera on briefly, for a viewer that reconnects
const PICTURE_TIMEOUT_MS = 30_000;

/** Runs ffmpeg once with a buffer as input and returns its output. */
export function convert(ffmpeg, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["pipe", "pipe", "ignore"] });
    const out = [];
    const timer = setTimeout(() => p.kill("SIGKILL"), 10_000);
    p.stdout.on("data", (d) => out.push(d));
    p.stdin.on("error", () => {});
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      if (code === 0 && buf.length) resolve(buf);
      else reject(new Error(`ffmpeg could not convert the picture (${code})`));
    });
    p.stdin.end(input);
  });
}

// Dimmed, so that it's clear when the picture turns live.
export const photoToFrame = (ffmpeg, jpeg) =>
  convert(ffmpeg, ["-i", "pipe:0", "-frames:v", "1", "-vf", `${FIT(format.width, format.height)},eq=brightness=-0.12:saturation=0.6,format=yuv420p`, "-f", "rawvideo", "pipe:1"], jpeg);
export const frameToJpeg = (ffmpeg, frame) =>
  convert(ffmpeg, [...raw(), "-i", "pipe:0", "-frames:v", "1", "-q:v", "3", "-f", "mjpeg", "pipe:1"], frame);
export const resizeJpeg = (ffmpeg, jpeg, w, h) =>
  convert(ffmpeg, ["-i", "pipe:0", "-frames:v", "1", "-vf", FIT(w & ~1, h & ~1), "-q:v", "4", "-f", "mjpeg", "pipe:1"], jpeg);

export const blankFrame = () => {
  const f = Buffer.alloc(frameBytes(), 128);
  f.fill(40, 0, format.width * format.height);
  return f;
};

/** One lens of one camera. Runs the camera only while somebody watches. */
export class LiveSource {
  constructor({ api, device, sensor, ffmpeg, maxMinutes = 10, peerOptions }) {
    Object.assign(this, { api, device, sensor, ffmpeg, maxMinutes, peerOptions });
    this.viewers = new Set();
    this.frame = null; // latest live frame
  }

  /** viewer: { onEnd(error) } */
  add(viewer) {
    this.viewers.add(viewer);
    clearTimeout(this.linger);
    if (!this.run) this.start();
  }

  remove(viewer) {
    if (!this.viewers.delete(viewer) || this.viewers.size) return;
    clearTimeout(this.linger);
    this.linger = setTimeout(() => this.stop(), LINGER_MS);
  }

  start() {
    const run = (this.run = { started: Date.now() });
    const current = () => this.run === run;
    const end = (err) => { if (current()) this.stop(err); };
    log.info(`${this.device.name}: waking the camera`);

    const decoder = (run.decoder = spawn(this.ffmpeg, [
      "-hide_banner", "-loglevel", "error",
      // Not "-fflags nobuffer": it drops the first keyframe, which costs seconds.
      "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "0", "-thread_type", "slice",
      "-f", "h264", "-i", "pipe:0", "-an", "-vf", `${FIT(format.width, format.height)},format=yuv420p`, "-fps_mode", "passthrough",
      "-f", "rawvideo", "pipe:1",
    ], { stdio: ["pipe", "pipe", "ignore"] }));
    decoder.stdin.on("error", () => {});
    decoder.on("error", (e) => end(e));
    decoder.on("close", () => end(new Error("The video decoder stopped")));

    const size = frameBytes();
    let buf = Buffer.allocUnsafe(size), filled = 0;
    decoder.stdout.on("data", (chunk) => {
      for (let i = 0; i < chunk.length;) {
        const n = Math.min(chunk.length - i, size - filled);
        chunk.copy(buf, filled, i, i + n);
        filled += n;
        i += n;
        if (filled < size) continue;
        if (current()) {
          if (!this.frame) log.info(`${this.device.name}: live after ${((Date.now() - run.started) / 1000).toFixed(1)} s`);
          this.frame = buf;
          clearTimeout(run.pictureTimer);
        }
        buf = Buffer.allocUnsafe(size);
        filled = 0;
      }
    });

    const assembler = new H264Assembler({
      onData: (d) => decoder.stdin.write(d),
      onLoss: () => run.session.requestKeyframe(),
    });
    run.session = createSession(this.api, this.device, this.sensor, {
      onRtp: (seq, payload) => assembler.push(seq, payload),
      onEnd: end,
    }, this.peerOptions);
    // Ask for a full picture until one has arrived.
    run.keyframes = setInterval(() => { if (!assembler.started) run.session.requestKeyframe(); }, 1000);
    run.pictureTimer = setTimeout(() => end(new Error("No picture arrived; the camera may be offline or its battery empty")), PICTURE_TIMEOUT_MS);
    run.limit = setTimeout(() => end(new Error(`Stopped after ${this.maxMinutes} minutes to save the camera's battery`)), this.maxMinutes * 60_000);
    run.session.start().catch(end);
  }

  stop(err) {
    const run = this.run;
    if (!run) return;
    this.run = null;
    clearTimeout(this.linger);
    clearInterval(run.keyframes);
    clearTimeout(run.pictureTimer);
    clearTimeout(run.limit);
    this.closing = run.session.close();
    run.decoder.kill("SIGKILL");
    if (this.frame) this.onLastFrame?.(this.frame);
    this.frame = null;
    log[err ? "warn" : "info"](`${this.device.name}: live view ended${err ? `: ${err.message}` : ""}`);
    const viewers = [...this.viewers];
    this.viewers.clear();
    for (const v of viewers) v.onEnd(err);
  }

  /** Stops, and waits until Birdfy knows. */
  async shutDown() {
    this.stop();
    await this.closing;
  }
}

/** Encodes one viewer's stream. `output` holds ffmpeg's output arguments; "pipe:1" makes it readable as `stdout`. */
export class Encoder {
  constructor({ ffmpeg, nextFrame, video, output, onExit }) {
    const { width, height, bitrate, profile, level } = video;
    const { fps } = format;
    const rate = Math.min(video.fps, fps);
    const p = (this.process = spawn(ffmpeg, [
      "-hide_banner", "-loglevel", "error", ...raw(), "-r", String(fps), "-i", "pipe:0", "-an",
      "-vf", FIT(width, height), "-r", String(rate), "-c:v", "libx264", "-preset", format.preset, "-tune", "zerolatency",
      "-pix_fmt", "yuv420p", "-profile:v", profile, "-level:v", level, "-g", String(rate * 2), "-bf", "0",
      "-b:v", `${bitrate}k`, "-maxrate", `${bitrate}k`, "-bufsize", `${bitrate * 2}k`, ...output,
    ], { stdio: ["pipe", "pipe", "pipe"] }));
    this.stdout = p.stdout;
    p.stdin.on("error", () => {});
    p.stderr.on("data", (d) => log.debug("encoder:", String(d).trim().slice(0, 200)));
    p.on("error", (e) => onExit(e));
    p.on("close", () => { clearInterval(this.timer); if (!this.stopped) onExit(new Error("The video encoder stopped")); });
    // Send as many frames as the clock asks for; skip when ffmpeg is behind.
    const began = Date.now(), limit = frameBytes() * 2;
    let written = 0;
    this.timer = setInterval(() => {
      const due = Math.floor(((Date.now() - began) * fps) / 1000) + 1;
      if (due - written > fps) written = due - 1; // after sleep, don't replay the gap
      while (written < due) {
        written++;
        if (p.stdin.writableLength < limit) p.stdin.write(nextFrame());
      }
    }, 1000 / fps / 2);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.process.kill("SIGKILL");
  }
}

/** Where an Apple device wants its encrypted video. */
export function srtpOutput({ address, port, key, pt, ssrc, mtu }) {
  const host = address.includes(":") ? `[${address}]` : address;
  return [
    "-payload_type", String(pt), "-ssrc", String(ssrc), "-f", "rtp",
    "-srtp_out_suite", "AES_CM_128_HMAC_SHA1_80", "-srtp_out_params", key,
    `srtp://${host}:${port}?rtcpport=${port}&pkt_size=${mtu}`,
  ];
}
