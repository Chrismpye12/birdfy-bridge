// Runs the Home Assistant app's own start-up program and uses it the way Scrypted and Home Assistant do.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listen, pageServer, qrSvg } from "../src/server.js";
import { birdEvent, fakeCloud, FFMPEG } from "./fake-cloud.js";
import { until } from "./home-client.js";

const HERE = new URL(".", import.meta.url).pathname;
const API = "http://127.0.0.1:47129", PAGE = "http://127.0.0.1:47130";

function runApp(dir, cloud) {
  const p = spawn(process.execPath, ["--import", join(HERE, "redirect.js"), join(HERE, "../src/ha.js")],
    { env: { ...process.env, BIRDFY_DATA_DIR: dir, FAKE_CLOUD: cloud.rewriteUrl("https://").replace(/\/$/, ""), FFMPEG } });
  p.log = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (p.log += d));
  p.done = new Promise((r) => p.on("close", (code) => r(code)));
  return p;
}

test("Home Assistant app: starts, streams, reports visits, and keeps strangers out", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "birdfy-ha-"));
  const cloud = await fakeCloud({ wakeMs: 1500 });
  cloud.state.events = [birdEvent("old")];
  writeFileSync(join(dir, "options.json"), JSON.stringify({
    email: "a@b.c", password: "password", homekit: true, animal_sensors: true, quality: "720p", birds_only: true, poll_seconds: 30, max_live_minutes: 10,
  }));
  const app = runApp(dir, cloud);
  let ff;
  try {
    const ready = () => app.log.includes("Camera: Garden");
    await until(ready, 15_000, "the app to start").catch((e) => { throw new Error(`${e.message}\n${app.log}`); });
    const { key, devices } = JSON.parse(readFileSync(join(dir, "state.json")));
    assert.equal(statSync(join(dir, "state.json")).mode & 0o777, 0o600);
    assert.equal(devices.length, 1);

    // Nothing without the key, and the status page only for Home Assistant.
    for (const path of ["/cameras", "/events", "/still/x.jpg", "/live/x.ts?key=wrong"]) assert.equal((await fetch(API + path)).status, 401);
    assert.equal((await fetch(PAGE)).status, 403);

    const headers = { Authorization: `Bearer ${key}` };
    const [camera] = await (await fetch(`${API}/cameras`, { headers })).json();
    assert.equal(camera.name, "Garden");
    assert.ok(!JSON.stringify(camera).includes("S1"), "the serial number stays private");
    const still = Buffer.from(await (await fetch(`${API}/still/${camera.id}.jpg?key=${key}&w=320&h=180`)).arrayBuffer());
    assert.deepEqual([...still.subarray(0, 2)], [0xff, 0xd8]);
    assert.equal((await fetch(`${API}/live/nope.ts`, { headers })).status, 404);
    assert.equal(cloud.state.plays.length, 0, "the camera is still asleep");

    // Live: read it with ffmpeg, like Scrypted and Home Assistant.
    const seen = [];
    ff = spawn(FFMPEG, ["-loglevel", "error", "-analyzeduration", "1000000", "-probesize", "500000", "-f", "mpegts",
      "-i", `${API}/live/${camera.id}.ts?key=${key}`, "-vf", "scale=16:9", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    let rest = Buffer.alloc(0);
    const t0 = Date.now();
    ff.stdout.on("data", (d) => {
      rest = Buffer.concat([rest, d]);
      while (rest.length >= 432) { seen.push([...rest.subarray(240, 243)]); if (seen.length === 1) seen.first = Date.now() - t0; rest = rest.subarray(432); }
    });
    await until(() => seen.at(-1)?.[0] > 180 && seen.at(-1)[2] < 80, 20_000, "the live picture");
    assert.ok(seen[0][2] > 60 && seen[0][0] < 60, `expected the photo first, got ${seen[0]}`);
    console.log(`network stream: first frame after ${seen.first} ms, live after ${Date.now() - t0} ms`);
    ff.kill("SIGKILL");
    await until(() => cloud.state.closes === 1 && cloud.state.streaming === 0, 10_000, "the camera to go back to sleep");
    assert.deepEqual(cloud.state.bad, []);

    await until(() => JSON.parse(readFileSync(join(dir, "state.json"))).animals?.[camera.id]?.includes("Blue Jay"), 5000, "the animal to be remembered");

    // A restart keeps the key and the Home pairing, also while Birdfy is down.
    const before = readFileSync(join(dir, "state.json"), "utf8");
    app.kill("SIGTERM");
    assert.equal(await app.done, 0);
    await cloud.close();
    const again = runApp(dir, cloud);
    try {
      await until(() => again.log.includes("Camera: Garden"), 15_000, "a start without Birdfy").catch((e) => { throw new Error(`${e.message}\n${again.log}`); });
      const after = JSON.parse(readFileSync(join(dir, "state.json")));
      assert.deepEqual({ key: after.key, pairing: after.pairing }, { key, pairing: JSON.parse(before).pairing });
    } finally { again.kill("SIGTERM"); await again.done; }
    assert.ok(![app.log, again.log].some((l) => l.includes(key) || l.includes("5f4dcc3b")), "no secrets in the log");
  } finally {
    ff?.kill("SIGKILL");
    app.kill("SIGKILL");
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status page: shows problems, escapes names, and draws a scannable code", async () => {
  let state = { key: "k", homekit: true, pincode: "482-19-375", problem: "Birdfy did not accept <this>" };
  const server = await listen(pageServer({ current: () => state, allow: "127.0.0.1" }), 0, "127.0.0.1");
  const get = async () => (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
  try {
    assert.match(await get(), /accept &#60;this&#62;/);
    state = { ...state, problem: undefined, running: {
      cameras: [{ id: "ab12", name: "<img src=x>", device: {} }],
      bridge: { setupURI: () => "X-HM://0023ISYWYAB12", _accessoryInfo: { paired: () => false } },
    } };
    const html = await get();
    assert.ok(html.includes("482-19-375") && html.includes("<svg") && !html.includes("<img src=x>"));
  } finally { server.close(); }
  assert.match(qrSvg("X-HM://0023ISYWYAB12"), /^<svg.*M4 4h1v1h-1z/);
});
