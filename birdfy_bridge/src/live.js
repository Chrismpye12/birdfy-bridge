// Live video from Birdfy over WebRTC. Two routes, depending on the model:
//  - the Birdfy relay (one HTTP offer/answer), and
//  - VicoHome (a signalling socket, then a data channel command).
import { randomUUID } from "node:crypto";
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useH264, useOPUS } from "werift";
import { BirdfyError } from "./birdfy-api.js";
import { log } from "./log.js";

const h264 = (profile) => useH264({ parameters: `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}` });
const RELAY_PROFILES = ["42e01f", "42001f", "4d001f", "64001f", "f4001f"];
const VICO_PROFILES = ["42e01f", "42001f", "4d001f", "f4001f"];

class Session {
  /** callbacks: onRtp(sequenceNumber, payload), onEnd(error) */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.closed = false;
    this.cleanup = [];
  }

  createPeer(profiles, extra = {}) {
    const pc = new RTCPeerConnection({
      codecs: { audio: [useOPUS()], video: profiles.map(h264) },
      bundlePolicy: "max-bundle",
      ...extra,
    });
    this.pc = pc;
    this.cleanup.push(() => pc.close());
    pc.onTrack.subscribe((track) => {
      if (track.kind !== "video") return;
      track.onReceiveRtp.subscribe((rtp) => {
        this.ssrc = rtp.header.ssrc;
        if (!this.closed) this.callbacks.onRtp(rtp.header.sequenceNumber, rtp.payload);
      });
    });
    pc.connectionStateChange.subscribe((state) => {
      log.debug("WebRTC", state);
      if (state === "failed") this.end(new BirdfyError("The connection to the camera failed"));
    });
    return pc;
  }

  requestKeyframe() {
    if (this.closed || !this.ssrc) return;
    this.videoReceiver?.sendRtcpPLI(this.ssrc)?.catch?.(() => {});
  }

  end(err) {
    if (this.closed) return;
    this.close();
    this.callbacks.onEnd(err);
  }

  /** Resolves once Birdfy has been told, so that the camera can sleep. */
  close() {
    if (this.closed) return this.closing;
    this.closed = true;
    this.closing = Promise.allSettled(this.cleanup.reverse().map(async (fn) => fn()));
    return this.closing;
  }
}

export class RelaySession extends Session {
  constructor(api, device, sensor, callbacks, peerOptions) {
    super(callbacks);
    Object.assign(this, { api, device, sensor, peerOptions });
  }

  async start() {
    const { api, device, sensor } = this;
    const pc = this.createPeer(RELAY_PROFILES, this.peerOptions);
    pc.addTransceiver("audio", { direction: "recvonly" });
    this.videoReceiver = pc.addTransceiver("video", { direction: "recvonly" }).receiver;
    // The relay takes one complete offer, so gather the candidates while the camera wakes up.
    const gathered = pc.createOffer().then((o) => pc.setLocalDescription(o));
    gathered.catch(() => {});
    const key = await api.relayStart(device.serial, sensor);
    const externalId = randomUUID();
    const hangUp = () => api.relayClose(device.serial, sensor, key, externalId).catch((e) => log.debug("Close:", e.message));
    if (this.closed) return hangUp();
    this.cleanup.push(hangUp);
    await gathered;
    const answer = await api.relayOpen(device.serial, sensor, key, externalId, pc.localDescription.sdp);
    if (this.closed) return;
    if (!/a=rtpmap:\d+ H264\//i.test(answer)) {
      throw new BirdfyError("The camera isn't sending H.264. In the Birdfy app, set Video encoding to H.264");
    }
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  }
}

const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const decode = (s) => JSON.parse(Buffer.from(s, "base64").toString());

export function vicoSignalUrl(t, { allowInsecure = false } = {}) {
  const url = new URL(t.signalServer);
  const trusted = url.protocol === "wss:" && /\.(smartvideogo\.com|vicohome\.io)$/.test(url.hostname);
  if (!trusted && !allowInsecure) throw new BirdfyError("Unexpected signalling server");
  const auth = new URLSearchParams(`sign=${t.sign}`);
  if (!t.groupId || !t.id || !auth.get("sign") || !auth.get("accessToken")) throw new BirdfyError("Incomplete live ticket");
  url.pathname = `/${encodeURIComponent(t.groupId)}/viewer/${encodeURIComponent(t.id)}`;
  url.search = new URLSearchParams({
    traceId: t.traceId, time: String(t.time), sign: auth.get("sign"), accessToken: auth.get("accessToken"), name: "a4x",
  }).toString();
  return url.toString();
}

export function vicoPacket(obj, seq) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(12);
  head.set([0xab, 0xcd, 0x18, 0]);
  head.writeUInt16BE(seq & 0xffff, 4);
  head.writeUInt16BE(body.length, 10);
  return Buffer.concat([head, body]);
}

export class VicoSession extends Session {
  constructor(api, device, _sensor, callbacks, peerOptions = {}) {
    super(callbacks);
    const { allowInsecure, ...rest } = peerOptions;
    Object.assign(this, { api, device, peerOptions: rest, allowInsecure });
    this.local = [];
    this.sent = [];
    this.remote = [];
    this.chain = Promise.resolve();
  }

  async start() {
    const t = (this.ticket = await this.api.vicoTicket(this.device));
    if (this.closed) return;
    const url = vicoSignalUrl(t, { allowInsecure: this.allowInsecure });
    this.sid = `web-${t.id}-${Date.now()}`;
    const iceServers = [].concat(t.iceServer || []).map((s) => {
      const urls = [].concat(s.url || s.urls || []).map(String);
      const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(s.ipAddress || "") ? s.ipAddress : null;
      // Also offer the server by its address, in case its name doesn't resolve here.
      const byIp = ip ? urls.map((u) => u.replace(/^(turn|stun):[^:?]+/, `$1:${ip}`)) : [];
      const tcp = urls.filter((u) => u.startsWith("turn:") && !u.includes("transport=")).map((u) => `${u}?transport=tcp`);
      return { username: s.username, credential: s.credential, urls: [...new Set([...urls, ...byIp, ...tcp])] };
    });
    const pc = this.createPeer(VICO_PROFILES, { iceServers, iceGatheringCompletion: "standard", ...this.peerOptions });

    // The camera expects an audio sender, so send silence.
    const silence = new MediaStreamTrack({ kind: "audio" });
    pc.addTransceiver(silence, { direction: "sendrecv" });
    let n = 0;
    const timer = setInterval(() => {
      if (pc.connectionState !== "connected") return;
      n++;
      silence.writeRtp(new RtpPacket(
        new RtpHeader({ sequenceNumber: n & 0xffff, timestamp: (n * 960) >>> 0, payloadType: 96, ssrc: 1 }),
        Buffer.from([0xf8, 0xff, 0xfe]),
      ));
    }, 20);
    this.cleanup.push(() => clearInterval(timer));
    this.videoReceiver = pc.addTransceiver("video", { direction: "recvonly" }).receiver;

    pc.onIceCandidate.subscribe((c) => {
      if (!c?.candidate) return;
      const init = { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };
      this.local.push(init);
      if (this.answered) this.sendCandidate(init);
    });
    const dc = pc.createDataChannel("webDataChannel");
    let seq = 0;
    const command = (action, extra) => {
      if (this.closed || dc.readyState !== "open") return;
      dc.send(vicoPacket({
        action, requestID: `${Date.now()}-${100 + (seq % 900)}`, connectionID: "web",
        timeStamp: Math.floor(Date.now() / 1000), ...extra,
      }, ++seq));
    };
    dc.stateChanged.subscribe((state) => {
      if (state !== "open") return;
      const a = setTimeout(() => command("dataChannelConnected", { channelID: 1 }), 400);
      const b = setTimeout(() => command("startLive", { targetId: String(t.groupId), size: "1280x720", resolution: "auto" }), 800);
      this.cleanup.push(() => { clearTimeout(a); clearTimeout(b); });
    });
    this.offerReady = pc.createOffer().then((o) => pc.setLocalDescription(o));
    this.offerReady.catch(() => {});

    const ws = (this.ws = new WebSocket(url));
    this.cleanup.push(() => ws.close());
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      this.chain = this.chain.then(() => this.onSignal(e.data)).catch((err) => this.end(new BirdfyError(`Signalling failed: ${err.message}`)));
    };
    ws.onerror = () => { if (!this.answered) this.end(new BirdfyError("Can't reach the VicoHome signalling server")); };
    ws.onclose = () => { if (!this.answered) this.end(new BirdfyError("The camera didn't answer (it may be asleep or offline)")); };
  }

  send(type, payload, extra = {}) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      messageType: type, recipientClientId: String(this.ticket.groupId), senderClientId: String(this.ticket.id),
      sessionId: this.sid, mode: "vicoo", messagePayload: encode(payload), ...extra,
    }));
  }

  // The offer goes out without candidates; the camera only answers that kind.
  sendOffer() {
    const sdp = this.pc.localDescription.sdp.split(/\r?\n/)
      .filter((l) => !l.startsWith("a=candidate:") && l !== "a=end-of-candidates").join("\r\n");
    this.send("SDP_OFFER", { type: "offer", sdp }, { resolution: "auto", viewerType: "netvue_web_sdk" });
  }

  // A long candidate list makes the camera give up, so send two of each routed kind.
  sendCandidate(c) {
    const kind = / typ (\w+)/.exec(c.candidate)?.[1];
    if (kind !== "host" && this.sent.filter((s) => s.kind === kind).length >= 2) return;
    this.sent.push({ kind, c });
    this.send("ICE_CANDIDATE", c);
  }

  async onSignal(raw) {
    if (this.closed) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const type = msg?.messageType;
    log.debug("Signal", String(type).slice(0, 30));
    if (type === "PEER_IN") {
      let peer = {};
      try { peer = decode(msg.messagePayload) || {}; } catch { /* presence without details */ }
      const camera = String(this.ticket.groupId);
      const ids = [msg.senderClientId, peer.clientId, peer.peerId, peer.id, peer.serialNumber, peer.senderClientId].map(String);
      if (!ids.includes(camera) || this.answered || (this.offers || 0) > 3) return;
      this.offers = (this.offers || 0) + 1;
      await this.offerReady;
      this.sendOffer();
    } else if (type === "SDP_ANSWER" && this.pc.signalingState === "have-local-offer") {
      await this.pc.setRemoteDescription({ type: "answer", sdp: decode(msg.messagePayload).sdp });
      this.answered = true;
      for (const c of this.remote.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
      for (const c of this.local) this.sendCandidate(c);
      const every = Number(this.ticket.signalPingInterval);
      if (every >= 1 && every <= 60) {
        const ping = setInterval(() => this.sent[0] && this.send("ICE_CANDIDATE", this.sent[0].c), every * 1000);
        this.cleanup.push(() => clearInterval(ping));
      }
    } else if (type === "ICE_CANDIDATE") {
      const c = decode(msg.messagePayload);
      if (this.answered) await this.pc.addIceCandidate(c).catch(() => {});
      else this.remote.push(c);
    }
  }
}

export const createSession = (api, device, sensor, callbacks, peerOptions) =>
  new (device.isVico ? VicoSession : RelaySession)(api, device, sensor, callbacks, peerOptions);
