// Client for the (unofficial, undocumented) Birdfy cloud API.
// Protocol details come from the MIT-licensed adkulik/ha-birdfy; see NOTICE.md.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { log } from "./log.js";

const UCID = "b3cf543b57";
const USER_AGENT = "Birdfy/1.19.2 (build 123960) NetvueSDK/1.6.1 Android/12";
const DEFAULT_REGION = "eu-central-1";
const MEDIA_BACKEND = "fused-v1";
const TIMEOUT_MS = 30_000;
const BIRD_LABEL_MASK = 32;
const DUAL_LENS = new Set(["N11", "N01"]);
const VICO_PRODUCTS = new Set(["O01"]);
const AGORA = new Set(["AGORA_WEBRTC", "AGORA_RTSA", "AGORA_RTC"]);
const VICO_APP = {
  bundle: "com.netviewtech.mynetvue", channelId: 1000, appBuild: "online-build", appName: "Netvue",
  appType: "iOS", countryId: "", tenantId: "netvue", version: 99999,
};

export class BirdfyError extends Error {}
export class BirdfyAuthError extends BirdfyError {}
export class BirdfyUnsupportedError extends BirdfyError {}

export const hashPassword = (password) => createHash("md5").update(password).digest("hex"); // the Birdfy login requires MD5

const hmac = (key, msg) => createHmac("sha256", key).update(msg).digest("hex");
export function signature(token, udid, userId, ts) {
  let key = `nvs1${token}`;
  for (const msg of [UCID, udid, userId, ts]) key = hmac(key, msg);
  return hmac(key, "nvs1_request");
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unwrap = (d) => (isObject(d) && isObject(d.data) ? { ret: d.ret, ...d.data } : d);

/** The parts of a camera record the bridge needs. Safe to keep on disk. */
export function parseDevice(d) {
  const serial = d.serialNumber || d.deviceSn || d.sn || d.addxSn;
  if (!serial) return null;
  const productCode = d.productCode ? String(d.productCode) : null;
  const vicoSerial = d.addxSn ? String(d.addxSn) : null;
  return {
    serial: String(serial),
    name: String(d.deviceName || d.name || "Birdfy"),
    model: String(d.model || d.modelNo || d.deviceModel || productCode || "Birdfy"),
    firmware: String(d.firmwareVersion || d.fwVersion || d.currentFirmware || "1.0"),
    productCode,
    lenses: DUAL_LENS.has(productCode) ? 2 : 1,
    vicoSerial,
    isVico: Boolean(vicoSerial && (d.onAddx === true || VICO_PRODUCTS.has(productCode) || !d.iotEndpoint)),
    region: d.iotRegion || d.region || null,
  };
}

const GENERIC = new Set(["bird", "unknown bird", "unknown", "animal"]);
const NOT_ANIMALS = /^(person|people|human|face|vehicle|car|package|motion)$/i;

export function parseEvent(d) {
  const id = d.alarmId || d.id;
  if (!id) return null;
  let time = Number(d.alertTime || d.time || 0);
  if (time < 1e12) time *= 1000;
  let details = d.description;
  if (typeof details === "string") {
    try { details = JSON.parse(details); } catch { details = null; }
  }
  if (!isObject(details)) details = {};
  const counts = new Map(), others = new Map();
  const count = (map, name) => map.set(name, (map.get(name) || 0) + 1);
  for (const frame of Object.values(isObject(details.aiLabels) ? details.aiLabels : {})) {
    for (const group of Array.isArray(frame) ? frame : []) {
      if (!isObject(group)) continue;
      const kind = String(group.name ?? "bird").trim();
      for (const o of group.objects || []) {
        const name = String(o?.desc || "").trim();
        if (kind === "bird") { if (name) count(counts, name); }
        else if (kind && !NOT_ANIMALS.test(kind)) count(others, name || kind); // squirrels and other visitors
      }
    }
  }
  const named = [counts, others].flatMap((m) => [...m].sort((a, b) => b[1] - a[1]).map(([n]) => n))
    .filter((n) => !GENERIC.has(n.toLowerCase()) && !NOT_ANIMALS.test(n));
  const isBird = counts.size > 0 || d.aiRecognitionStatus === "auto_success" ||
    Boolean(Number(d.labelMask || 0) & BIRD_LABEL_MASK);
  return { id: String(id), time, isBird, species: named[0] || null, raw: d, details };
}

export class BirdfyApi {
  /** `rewriteUrl` lets the tests point requests at a local fake cloud. */
  constructor({ email, passwordHash, udid, rewriteUrl = (u) => u }) {
    this.email = email.trim().toLowerCase();
    this.passwordHash = passwordHash;
    this.udid = udid;
    this.rewriteUrl = rewriteUrl;
    this.region = DEFAULT_REGION;
    this.local = "https://localweb.nvts.co";
    this.token = null;
    this.vicoAuth = new Map();
    this.vicoRegion = new Map();
  }

  async fetchJson(url, init) {
    // Birdfy serves the same API on two domains; try the twin if one is unreachable.
    const twin = url.includes(".nvts.co") ? url.replace(".nvts.co", ".netvue.co") : url.replace(".netvue.co", ".nvts.co");
    const urls = url.includes("centralapi") || twin === url ? [url] : [url, twin];
    let last;
    for (const u of urls) {
      try {
        const res = await fetch(this.rewriteUrl(u), { redirect: "error", ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* handled through the status or a missing field */ }
        return { status: res.status, data };
      } catch (err) {
        last = err;
        // Only when no connection was made, so that nothing is started twice.
        if (!["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN", "EHOSTUNREACH"].includes(err.cause?.code)) break;
      }
    }
    throw new BirdfyError(`Can't reach ${new URL(url).hostname} (${last.cause?.code || last.name})`);
  }

  login() {
    // One login at a time, however many requests found the session expired.
    this.loggingIn ??= this.doLogin().finally(() => { this.loggingIn = null; });
    return this.loggingIn;
  }

  async doLogin() {
    // After a rejected password, don't hammer the account with more attempts.
    if (this.authBlockedUntil > Date.now()) throw new BirdfyAuthError("Birdfy rejected the sign-in; run setup again");
    const { status, data: raw } = await this.fetchJson("https://localweb.nvts.co/v1/users/login/v2", {
      method: "POST",
      headers: {
        Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT,
        "x-nvs-ucid": UCID, "x-nvs-udid": this.udid,
      },
      body: JSON.stringify({ username: this.email, password: this.passwordHash, locale: "en-US", platform: 0 }),
    });
    if (status >= 500 || status === 429) throw new BirdfyError(`Birdfy sign-in is unavailable (HTTP ${status})`);
    const data = unwrap(raw) || {};
    const token = data.token || data.accessToken;
    const userId = data.userID ?? data.userId ?? data.userid;
    if (![0, undefined, null].includes(data.ret) || !token || userId === undefined) {
      this.authBlockedUntil = Date.now() + 3_600_000;
      throw new BirdfyAuthError("Birdfy did not accept this email and password");
    }
    this.userId = String(userId);
    this.region = String(data.region || DEFAULT_REGION);
    this.local = String(data.localEndpoint || "https://localweb.nvts.co");
    this.vicoAuth.clear();
    this.token = String(token);
  }

  async request(method, url, { params, body } = {}) {
    const full = params ? `${url}?${new URLSearchParams(params)}` : url;
    for (let attempt = 1; ; attempt++) {
      if (!this.token) await this.login();
      const used = this.token;
      const ts = String(Date.now());
      const { status, data } = await this.fetchJson(full, {
        method,
        headers: {
          Accept: "application/json", "User-Agent": USER_AGENT,
          "x-nvs-signature": signature(used, this.udid, this.userId, ts),
          "x-nvs-time": ts, "x-nvs-ucid": UCID, "x-nvs-udid": this.udid, "x-nvs-userid": this.userId,
          "x-nvs-version": '{"signature":2}',
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body && JSON.stringify(body),
      });
      if (status === 401 && attempt === 1) {
        if (this.token === used) this.token = null;
        continue;
      }
      if (status === 401) throw new BirdfyAuthError("Birdfy rejected the session");
      if (status >= 400) throw new BirdfyError(`Birdfy answered HTTP ${status}`);
      return unwrap(data);
    }
  }

  async devices() {
    if (!this.token) await this.login(); // sets this.local
    const data = await this.request("GET", `${this.local}/v1/devices/v3`);
    const list = Array.isArray(data) ? data : data?.devices || data?.deviceList || [];
    return list.filter(isObject).map(parseDevice).filter(Boolean);
  }

  async events(serial, limit = 30) {
    if (!this.token) await this.login(); // sets this.region
    const data = await this.request("GET", `https://${this.region}-api2.nvts.co/devices/${serial}/events`, {
      params: { limit, ignoreAiLabels: "false", reverse: 1 },
    });
    const list = Array.isArray(data) ? data : data?.events || [];
    return list.filter(isObject).map(parseEvent).filter(Boolean).sort((a, b) => b.time - a.time);
  }

  /** The main photo of one event as a JPEG buffer, or null. */
  async eventPhoto(serial, event) {
    const { raw, details } = event;
    const pictures = Array.isArray(raw.pictureList) ? raw.pictureList : String(raw.pictureList || "").split(",").filter(Boolean);
    const item = {
      serialnumber: serial, alarmId: event.id, dataGroup: ["video", "pic"], pic: raw.pic || "",
      pictureList: pictures, type: raw.type ?? 50,
    };
    if (raw.labelMask != null) item.labelMask = raw.labelMask;
    for (const k of ["recordDir", "recordUrl", "aiRecordDir"]) if (details[k]) item[k] = details[k];
    const data = await this.request("POST", "https://centralapi.nvts.co/event/downloadLink", { body: { eventList: [item] } });
    const urls = (data?.eventList || []).find((i) => String(i?.alarmId) === event.id)?.picList?.filter((u) => typeof u === "string" && u) || [];
    const fileName = (v) => String(v).split("?")[0].split("/").pop().split(":").pop();
    const url = urls.find((u) => raw.pic && fileName(u) === fileName(raw.pic)) || urls[0];
    if (!url) return null;
    const res = await fetch(this.rewriteUrl(url), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  }

  // --- Live view through Birdfy's own WebRTC relay ---

  async relayStart(serial, sensor) {
    if (!this.token) await this.login();
    let provider;
    // Birdfy normally answers the first request with its relay; if not, ask for the relay by name.
    for (const wanted of ["AGORA_WEBRTC", "NV_RELAY"]) {
      const data = await this.request("POST", `https://${this.region}-api2.netvue.co/devices/${serial}/play`, {
        body: { serialNumber: serial, callType: 0, sensorId: sensor, provider: wanted, mediaBackendVersion: MEDIA_BACKEND },
      });
      provider = data?.provider;
      if (provider === "NV_RELAY" && data.sessionKey) return String(data.sessionKey);
    }
    if (AGORA.has(provider)) throw new BirdfyUnsupportedError("This camera only streams over Agora, which the bridge can't play yet");
    throw new BirdfyError("Birdfy did not start a live session");
  }

  relayAction(action, serial, sensor, sessionKey, externalId, extra = {}) {
    return this.request("POST", `https://api2.netvue.co/devices/${serial}/play`, {
      body: {
        serialNumber: serial, provider: "NV_RELAY", mediaBackendVersion: MEDIA_BACKEND, callType: 0, sensorId: sensor,
        sessionKey, rtcAction: action, rtcClient: "web-client", externalSessionId: externalId, ...extra,
      },
    });
  }

  async relayOpen(serial, sensor, sessionKey, externalId, offer) {
    const answer = (await this.relayAction("open", serial, sensor, sessionKey, externalId, { offer }))?.rtcAnswer;
    if (typeof answer !== "string" || !answer.startsWith("v=0")) throw new BirdfyError("The Birdfy relay sent no answer");
    return answer;
  }

  relayClose(serial, sensor, sessionKey, externalId) {
    return this.relayAction("close", serial, sensor, sessionKey, externalId);
  }

  // --- Live view of cameras on the VicoHome cloud ---

  async vicoToken(region) {
    const cached = this.vicoAuth.get(region);
    if (cached && cached.until > Date.now()) return cached;
    const data = await this.request("GET", "https://api2.netvue.co/addx/token/v2", { params: { region } });
    let endpoint;
    try { endpoint = new URL(data.endpoint); } catch { throw new BirdfyError("No VicoHome address in the Birdfy answer"); }
    // The token goes to this host, so accept nothing but VicoHome itself.
    if (endpoint.protocol !== "https:" || !endpoint.hostname.endsWith(".vicohome.io") || !data.token) {
      throw new BirdfyError("Unexpected VicoHome address in the Birdfy answer");
    }
    const auth = {
      token: data.token.startsWith("Bearer ") ? data.token : `Bearer ${data.token}`,
      base: endpoint.origin, language: data.language || "en", country: String(data.countryNo || "US").toUpperCase(),
      until: Date.now() + 1_800_000,
    };
    this.vicoAuth.set(region, auth);
    return auth;
  }

  async vicoRequest(device, path, region, extra = {}) {
    for (let attempt = 1; ; attempt++) {
      const auth = await this.vicoToken(region);
      const { status, data } = await this.fetchJson(`${auth.base}${path}`, {
        method: "POST",
        headers: {
          Authorization: auth.token, Accept: "application/json", "Content-Type": "application/json", "X-Nvs-A4x-Region": region,
        },
        body: JSON.stringify({
          requestId: randomUUID(), language: auth.language, countryNo: auth.country, serialNumber: device.vicoSerial,
          app: VICO_APP, ...extra,
        }),
      });
      if (status === 200 && data?.result === 0) return data.data || {};
      this.vicoAuth.delete(region);
      if (attempt === 1 && (status === 200 || status === 401)) continue;
      throw new BirdfyError(`VicoHome refused ${path} (HTTP ${status}, result ${Number(data?.result) || "none"})`);
    }
  }

  async vicoTicket(device) {
    if (!this.token) await this.login();
    const regions = new Set([this.vicoRegion.get(device.serial), this.region, device.region].filter(Boolean));
    let last;
    for (const region of regions) {
      try {
        // Battery cameras sleep between sessions; wake the camera before asking.
        await this.vicoRequest(device, "/device/wakeupDevice", region).then(
          () => new Promise((r) => setTimeout(r, 1200)),
          (err) => log.debug("Wake-up:", err.message),
        );
        const ticket = await this.vicoRequest(device, "/device/getWebrtcTicket", region, { verifyDormancyStatus: true });
        if (!ticket.signalServer || !ticket.iceServer) throw new BirdfyError("No live ticket in the VicoHome answer");
        this.vicoRegion.set(device.serial, region);
        return ticket;
      } catch (err) { last = err; }
    }
    throw last;
  }
}
