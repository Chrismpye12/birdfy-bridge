// A stand-in for the Birdfy cloud plus a camera that streams a solid red H.264 picture over real WebRTC.
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { once } from "node:events";
import { MediaStreamTrack, RTCPeerConnection, RtpPacket, useH264, useOPUS } from "werift";
import { WebSocketServer } from "ws";
import { signature } from "../src/birdfy-api.js";

export const FFMPEG = process.env.FFMPEG || "/opt/homebrew/bin/ffmpeg";
export const LOCAL_ICE = { iceUseDefaultStunServer: false, iceServers: [] };
const TOKEN = "test-token", USER = "42";
const codecs = { audio: [useOPUS()], video: [useH264({ parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" })] };

export function jpeg(color) {
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, ["-loglevel", "error", "-f", "lavfi", "-i", `color=${color}:s=640x360`, "-frames:v", "1", "-f", "mjpeg", "pipe:1"]);
    const out = [];
    p.stdout.on("data", (d) => out.push(d));
    p.on("close", () => resolve(Buffer.concat(out)));
  });
}

export async function fakeCloud({ vico = false, provider = "NV_RELAY", wakeMs = 0 } = {}) {
  const state = { logins: 0, plays: [], closes: 0, events: [], bad: [], commands: [], expireOnce: false, streaming: 0, candidateFirst: false };
  const photo = await jpeg("blue");
  const cleanup = [];

  async function camera(pc) {
    const track = new MediaStreamTrack({ kind: "video" });
    const udp = createSocket("udp4");
    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    const begin = () => {
      if (state.ended) return;
      const ff = spawn(FFMPEG, ["-loglevel", "error", "-re", "-f", "lavfi", "-i", "color=red:s=1280x720:r=15", "-c:v", "libx264",
        "-profile:v", "baseline", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "15", "-f", "rtp", `rtp://127.0.0.1:${udp.address().port}?pkt_size=1200`],
      { stdio: "ignore" });
      state.streaming++;
      let done = false;
      const stop = () => { if (done) return; done = true; state.streaming--; ff.kill("SIGKILL"); try { udp.close(); } catch { /* closed */ } };
      cleanup.push(stop);
      pc.connectionStateChange.subscribe((s) => { if (["closed", "failed", "disconnected"].includes(s)) stop(); });
      state.stopCamera = stop;
    };
    udp.on("message", (m) => { try { track.writeRtp(RtpPacket.deSerialize(m)); } catch { /* closing */ } });
    return { track, begin };
  }

  async function answerOffer(sdp, opts = {}) {
    const pc = new RTCPeerConnection({ codecs, ...LOCAL_ICE, bundlePolicy: "max-bundle" });
    cleanup.push(() => pc.close());
    const cam = await camera(pc);
    pc.onDataChannel.subscribe((dc) => dc.onMessage.subscribe((m) => {
      const head = m.subarray(0, 12);
      const cmd = JSON.parse(m.subarray(12).toString());
      if (head[0] !== 0xab || head[1] !== 0xcd || head.readUInt16BE(10) !== m.length - 12) state.bad.push("data channel header");
      state.commands.push(cmd.action);
      if (cmd.action === "startLive") cam.begin(); // like the real camera: no video before this command
    }));
    await pc.setRemoteDescription({ type: "offer", sdp });
    const video = pc.getTransceivers().find((t) => t.kind === "video");
    video.sender.replaceTrack(cam.track);
    video.setDirection ? video.setDirection("sendonly") : (video.direction = "sendonly");
    await pc.setLocalDescription(await pc.createAnswer());
    if (opts.autoStart) pc.connectionStateChange.subscribe((s) => { if (s === "connected") cam.begin(); });
    return pc;
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const url = new URL(req.url, "http://x");
    const path = url.pathname.replace(/^\/[^/]+/, ""); // the first part is the original host name
    const host = url.pathname.split("/")[1];
    const reply = (data, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (path === "/v1/users/login/v2") {
      state.logins++;
      if (body.password !== "5f4dcc3b5aa765d61d8327deb882cf99") return reply({ ret: 1005, msg: "wrong" });
      return reply({ ret: 0, data: { token: TOKEN, userID: USER, region: "us-east-1", localEndpoint: "https://localweb.nvts.co" } });
    }
    if (path === "/photo.jpg") { res.writeHead(200, { "Content-Type": "image/jpeg" }); return res.end(photo); }
    if (host.endsWith("vicohome.io")) {
      if (req.headers.authorization !== "Bearer vico") return reply({ result: -1 }, 401);
      if (path === "/device/wakeupDevice") return reply({ result: 0 });
      return reply({ result: 0, data: {
        signalServer: `ws://127.0.0.1:${server.address().port}`, iceServer: [], groupId: "CAM1", id: "viewer1", traceId: "t", time: 1,
        sign: "abc&accessToken=def", signalPingInterval: 1,
      } });
    }
    const h = req.headers;
    if (h["x-nvs-signature"] !== signature(TOKEN, h["x-nvs-udid"], USER, h["x-nvs-time"])) state.bad.push(`signature on ${path}`);
    if (state.expireOnce) { state.expireOnce = false; return reply({ ret: 401 }, 401); }
    if (path === "/v1/devices/v3") {
      return reply({ data: { devices: [vico
        ? { serialNumber: "S1", deviceName: "Garden", productCode: "O01", addxSn: "V1", onAddx: true }
        : { serialNumber: "S1", deviceName: "Garden", productCode: "O32", iotEndpoint: "x-ats.iot.us-east-1.amazonaws.com" }] } });
    }
    if (path.endsWith("/events")) return reply({ events: state.events });
    if (path === "/event/downloadLink") return reply({ data: { eventList: body.eventList.map((e) => ({ alarmId: e.alarmId, picList: ["https://media.example/photo.jpg"] })) } });
    if (path === "/addx/token/v2") return reply({ data: { token: "vico", endpoint: "https://api-us.vicohome.io" } });
    if (path.endsWith("/play")) {
      state.plays.push(body.rtcAction || "start");
      if (!body.rtcAction) {
        await new Promise((r) => setTimeout(r, wakeMs));
        return reply({ provider, sessionKey: provider === "NV_RELAY" ? "key" : undefined });
      }
      if (body.rtcAction === "close") { state.closes++; state.stopCamera?.(); return reply({ ret: 0 }); }
      if (!body.offer.includes("a=candidate:")) state.bad.push("relay offer without candidates");
      const pc = await answerOffer(body.offer, { autoStart: true });
      return reply({ rtcAnswer: pc.localDescription.sdp });
    }
    reply({}, 404);
  });

  // VicoHome signalling: announces the camera, then swaps offer, answer and candidates.
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws, req) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname !== "/CAM1/viewer/viewer1" || u.searchParams.get("accessToken") !== "def" || u.searchParams.get("sign") !== "abc") state.bad.push("signalling address");
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
    const send = (messageType, payload) => ws.send(JSON.stringify({ messageType, senderClientId: "CAM1", messagePayload: enc(payload) }));
    let pc;
    const early = [];
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw);
      const payload = JSON.parse(Buffer.from(msg.messagePayload, "base64"));
      if (msg.messageType === "SDP_OFFER") {
        if (payload.sdp.includes("a=candidate:")) state.bad.push("VicoHome offer with candidates");
        pc = await answerOffer(payload.sdp);
        send("SDP_ANSWER", { type: "answer", sdp: pc.localDescription.sdp });
        for (const c of early) pc.addIceCandidate(c).catch(() => {});
      } else if (msg.messageType === "ICE_CANDIDATE") {
        if (pc) pc.addIceCandidate(payload).catch(() => {}); else { state.bad.push("candidate before the answer"); early.push(payload); }
      }
    });
    setTimeout(() => send("PEER_IN", { clientId: "CAM1" }), 50);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    rewriteUrl: (u) => u.replace(/^https:\//, base),
    async close() {
      state.ended = true;
      for (const fn of cleanup) await Promise.resolve(fn()).catch?.(() => {});
      wss.clients.forEach((c) => c.terminate());
      wss.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

export const birdEvent = (id, species = "Blue Jay") => ({
  alarmId: id, alertTime: Date.now(), pic: "nvs-pic:o/photo.jpg", aiRecognitionStatus: "auto_success", labelMask: 32,
  description: JSON.stringify({ aiLabels: { 0: [{ name: "bird", objects: [{ desc: species }] }] } }),
});
