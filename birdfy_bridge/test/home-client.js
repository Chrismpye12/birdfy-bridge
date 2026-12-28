// A minimal Apple Home: pairs over HAP, asks for a stream, and decodes the SRTP video that arrives.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
// Only the network part: the whole package loads a Bluetooth driver.
import httpClient from "hap-controller/lib/transport/ip/http-client.js";
import { FFMPEG } from "./fake-cloud.js";

const tlv = (...items) => Buffer.concat(items.map(([t, v]) => Buffer.concat([Buffer.from([t, v.length]), v])));
const u8 = (n) => Buffer.from([n]);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const f32 = (n) => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; };
function parse(buf) { const m = {}; for (let i = 0; i < buf.length; i += 2 + buf[i + 1]) m[buf[i]] = buf.subarray(i + 2, i + 2 + buf[i + 1]); return m; }
const short = (type) => type.replace(/^0*([0-9A-F]+)-0000-1000-8000-0026BB765291$/i, "$1").replace(/^0+/, "").toUpperCase();
async function freePort() { const s = createSocket("udp4"); s.bind(0, "127.0.0.1"); await once(s, "listening"); const { port } = s.address(); s.close(); return port; }

export async function pairHome(port, pairing) {
  const client = new httpClient.default(pairing.username, "127.0.0.1", port, undefined, { usePersistentConnections: true });
  await client.pairSetup(pairing.pincode);
  const { accessories } = await client.getAccessories();
  const camera = accessories.find((a) => a.services.some((s) => short(s.type) === "110"));
  const service = camera.services.find((s) => short(s.type) === "110");
  const iid = (svc, type) => `${camera.aid}.${svc.characteristics.find((c) => short(c.type) === type).iid}`;
  const motionId = iid(camera.services.find((s) => short(s.type) === "85"), "22");
  return {
    client, accessories, camera, motionId,
    read: async (id) => (await client.getCharacteristics([id])).characteristics[0].value,
    /** The animal sensors inside the camera, as [{ name, present }]. */
    async animals() {
      const all = (await client.getAccessories()).accessories;
      if (all.length !== accessories.length) throw new Error("the animals must not add accessories");
      const value = (s, type) => s.characteristics.find((c) => short(c.type) === type).value;
      return all.find((a) => a.aid === camera.aid).services.filter((s) => short(s.type) === "86")
        .map((s) => ({ name: value(s, "E3"), present: value(s, "71") === 1 }));
    },
    async openStream({ width = 1280, height = 720 } = {}) {
      const session = randomBytes(16), key = randomBytes(16), salt = randomBytes(14);
      const video = await freePort(), audio = await freePort();
      const srtp = tlv([1, u8(0)], [2, key], [3, salt]);
      const setup = iid(service, "118"), select = iid(service, "117");
      const address = tlv([1, u8(0)], [2, Buffer.from("127.0.0.1")], [3, u16(video)], [4, u16(audio)]);
      await client.setCharacteristics({ [setup]: tlv([1, session], [3, address], [4, srtp], [5, srtp]).toString("base64") });
      const got = parse(Buffer.from((await client.getCharacteristics([setup])).characteristics[0].value, "base64"));
      if (got[2][0] !== 0) throw new Error("the camera refused to prepare a stream");
      const cameraPort = parse(got[3])[3].readUInt16LE();

      const sdp = `v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\nm=video ${video} RTP/SAVP 99\na=rtpmap:99 H264/90000\n` +
        `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${Buffer.concat([key, salt]).toString("base64")}\n`;
      const ff = spawn(FFMPEG, ["-loglevel", "error", "-protocol_whitelist", "pipe,udp,rtp,srtp", "-fflags", "nobuffer", "-probesize", "50000",
        "-f", "sdp", "-i", "pipe:0", "-vf", "scale=16:9", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
      ff.stdin.end(sdp);
      const frames = [];
      let rest = Buffer.alloc(0);
      ff.stdout.on("data", (d) => {
        rest = Buffer.concat([rest, d]);
        while (rest.length >= 432) { const mid = 432 / 2 + 24; frames.push({ at: Date.now(), rgb: [...rest.subarray(mid, mid + 3)] }); rest = rest.subarray(432); }
      });
      await new Promise((r) => setTimeout(r, 300)); // let the receiver open its port

      const params = tlv([1, u8(1)], [2, u8(2)], [3, u8(0)]);
      const attributes = tlv([1, u16(width)], [2, u16(height)], [3, u8(30)]);
      const rtp = tlv([1, u8(99)], [2, u32(1)], [3, u16(1500)], [4, f32(0.5)], [5, u16(1378)]);
      const sound = tlv([1, u8(3)], [2, tlv([1, u8(1)], [2, u8(0)], [3, u8(1)], [4, u8(20)])], [3, tlv([1, u8(110)], [2, u32(2)], [3, u16(24)], [4, f32(5)], [6, u8(13)])], [4, u8(0)]);
      const control = (command) => tlv([1, session], [2, u8(command)]);
      const t0 = Date.now();
      await client.setCharacteristics({
        [select]: tlv([1, control(1)], [2, tlv([1, u8(0)], [2, params], [3, attributes], [4, rtp])], [3, sound]).toString("base64"),
      });
      return {
        frames, t0, cameraPort,
        stop: () => client.setCharacteristics({ [select]: tlv([1, control(0)]).toString("base64") }),
        kill: () => ff.kill("SIGKILL"),
      };
    },
  };
}
export async function until(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`Timed out waiting for: ${what}`);
}
