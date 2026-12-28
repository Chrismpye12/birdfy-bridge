// Two small web servers:
//  - the network API for Scrypted and Home Assistant's Generic Camera (needs the access key), and
//  - the status page inside Home Assistant (only Home Assistant itself may open it).
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { createRequire } from "node:module";
import { log } from "./log.js";

export const API_PORT = 47129, PAGE_PORT = 47130;
const HA_INGRESS = "172.30.32.2";
const digest = (s) => createHash("sha256").update(String(s)).digest();
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); server.on("error", (e) => log.warn(e.message)); resolve(server); });
  });
}

async function sendStill(camera, url, res) {
  const size = (n) => Math.min(Math.max(Number(url.searchParams.get(n)) || 0, 0), 3840);
  const [w, h] = [size("w"), size("h")];
  const jpeg = await camera.snapshot(w >= 16 && h >= 16 ? w : 0, h);
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpeg.length, "Cache-Control": "no-store" });
  res.end(jpeg);
}

/** current() returns { running } where running is what startBridge() gave, or undefined while starting. */
export function apiServer({ key, current }) {
  const wanted = digest(key);
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://bridge");
      const given = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1] || url.searchParams.get("key") || "";
      if (!timingSafeEqual(digest(given), wanted)) return res.writeHead(401).end("Wrong or missing access key");
      if (req.method !== "GET") return res.writeHead(405).end();
      const { running } = current();
      if (!running) return res.writeHead(503).end("The bridge is still starting");
      const [, kind, file = ""] = url.pathname.split("/");
      const camera = running.cameras.find((c) => file.startsWith(`${c.id}.`));
      if (kind === "cameras") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(running.cameras.map((c) => ({ id: c.id, name: c.name, model: c.device.model }))));
      } else if (kind === "events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        const send = (v) => res.write(`data: ${JSON.stringify(v)}\n\n`);
        const beat = setInterval(() => res.write(": alive\n\n"), 20_000);
        res.write(": hello\n\n");
        running.visits.on("visit", send);
        res.on("close", () => { clearInterval(beat); running.visits.off("visit", send); });
      } else if (kind === "still" && camera) {
        await sendStill(camera, url, res);
      } else if (kind === "live" && camera) {
        res.setHeader("Content-Type", "video/mp2t");
        if (!camera.streamTo(res)) res.writeHead(503).end("Too many viewers");
      } else res.writeHead(404).end("Not found");
    } catch (err) {
      log.warn(`Request failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}

/** The Home setup code as an SVG. */
export function qrSvg(text) {
  const require = createRequire(import.meta.url);
  const QRCode = require("qrcode-terminal/vendor/QRCode/index.js");
  const level = require("qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js");
  const qr = new QRCode(-1, level.M);
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let path = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" width="200" height="200" role="img" aria-label="Home setup code"><path fill="#fff" d="M0 0h${n + 8}v${n + 8}H0z"/><path d="${path}"/></svg>`;
}

const lanAddress = () => Object.entries(networkInterfaces())
  .filter(([name]) => !/^(lo|docker|hassio|veth|br-|utun|tun|tailscale|wg)/.test(name))
  .flatMap(([, list]) => list).find((a) => a.family === "IPv4" && !a.internal)?.address;

function page({ running, problem, key, homekit, pincode }) {
  const link = (host, path = "/") => `http://${host}:${API_PORT}${path}?key=${key}`;
  const field = (label, value) => `<label>${escape(label)}<input readonly value="${escape(value)}" onclick="this.select()"></label>`;
  const lan = lanAddress();
  const cameras = running?.cameras || [];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Birdfy Bridge</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:0 auto;padding:1.5rem 1rem 3rem}h1{font-size:1.4rem}h2{font-size:1.1rem;margin:2rem 0 .5rem}
img{width:100%;border-radius:8px;display:block;margin:.25rem 0 .75rem}label{display:block;margin:.6rem 0;font-size:.9rem}input{display:block;width:100%;box-sizing:border-box;font:13px ui-monospace,monospace;padding:.5rem;margin-top:.2rem}
.bad{border-left:4px solid #c62828;padding:.5rem .75rem}.pin{font:600 1.4rem ui-monospace,monospace}</style>
<h1>Birdfy Bridge</h1>
${problem ? `<p class="bad">${escape(problem)}</p>` : running ? "" : "<p>Signing in to Birdfy. Reload this page in a moment.</p>"}
${homekit && running ? `<h2>Apple Home</h2>${running.bridge._accessoryInfo?.paired() ? "<p>Connected to Apple Home.</p>"
    : `${qrSvg(running.bridge.setupURI())}<p>In the Home app, choose + &gt; Add Accessory and scan this code, or enter <span class="pin">${escape(pincode)}</span>. Home calls it uncertified; choose Add Anyway.</p>`}` : ""}
${running ? `<h2>Scrypted</h2><p>Paste this connection link into the Birdfy plugin's settings. Treat it like a password.</p>
${field("Scrypted on this machine", link("127.0.0.1"))}${lan ? field("Scrypted on another machine", link(lan)) : ""}` : ""}
${cameras.map((c) => `<h2>${escape(c.name)}</h2><img src="still/${c.id}.jpg" alt="Latest picture from ${escape(c.name)}">
<p>For a Home Assistant dashboard, add the Generic Camera integration with these addresses:</p>
${field("Still image URL", link("127.0.0.1", `/still/${c.id}.jpg`))}${field("Stream source URL", link("127.0.0.1", `/live/${c.id}.ts`))}`).join("")}
</html>`;
}

export function pageServer({ current, allow = HA_INGRESS }) {
  return createServer(async (req, res) => {
    try {
      if ((req.socket.remoteAddress || "").replace("::ffff:", "") !== allow) return res.writeHead(403).end();
      const url = new URL(req.url, "http://bridge");
      const still = /^\/still\/([0-9a-f]+)\.jpg$/.exec(url.pathname);
      const state = current();
      if (still) {
        const camera = state.running?.cameras.find((c) => c.id === still[1]);
        return camera ? await sendStill(camera, url, res) : res.writeHead(404).end();
      }
      if (url.pathname !== "/") return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(page(state));
    } catch (err) {
      log.warn(`Page failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
}
