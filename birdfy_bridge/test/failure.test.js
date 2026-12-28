import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BirdfyApi, hashPassword } from "../src/birdfy-api.js";
import { newPairing, startBridge } from "../src/bridge.js";
import { DEFAULTS } from "../src/config.js";
import { fakeCloud, FFMPEG, LOCAL_ICE } from "./fake-cloud.js";
import { pairHome, until } from "./home-client.js";

test("a live view that can't start ends cleanly, and the next try is possible", { timeout: 60_000 }, async () => {
  const storage = mkdtempSync(join(tmpdir(), "birdfy-test-"));
  const cloud = await fakeCloud({ provider: "AGORA_RTC" });
  const api = new BirdfyApi({ email: "a@b.c", passwordHash: hashPassword("password"), udid: "u", rewriteUrl: cloud.rewriteUrl });
  const config = { ...DEFAULTS, port: 47203, pairing: newPairing(), devices: await api.devices() };
  const running = await startBridge({ api, config, ffmpeg: FFMPEG, storage, bind: "127.0.0.1", peerOptions: LOCAL_ICE });
  const streams = [];
  try {
    const home = await pairHome(47203, config.pairing);
    const [camera] = running.cameras;
    assert.ok((await home.client.getImage(320, 240, home.camera.aid)).length > 100, "a still even without any visit");
    for (let i = 0; i < 2; i++) {
      streams.push(await home.openStream());
      await until(() => camera.streams.size === 0 && !camera.source.run, 8000, "the failed stream to end");
    }
    await home.client.close();
  } finally {
    streams.forEach((s) => s.kill());
    await running.close();
    await cloud.close();
    rmSync(storage, { recursive: true, force: true });
  }
});
