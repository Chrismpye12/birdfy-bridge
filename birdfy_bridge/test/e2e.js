// The whole chain, shared by the relay and VicoHome tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BirdfyApi, hashPassword } from "../src/birdfy-api.js";
import { newPairing, startBridge } from "../src/bridge.js";
import { DEFAULTS } from "../src/config.js";
import { birdEvent, fakeCloud, FFMPEG, LOCAL_ICE } from "./fake-cloud.js";
import { pairHome, until } from "./home-client.js";

const red = ([r, g, b]) => r > 180 && g < 80 && b < 80;
const blue = ([r, , b]) => b > 60 && r < 60;

export async function wholeChain({ vico, port }) {
  const storage = mkdtempSync(join(tmpdir(), "birdfy-test-"));
  const cloud = await fakeCloud({ vico, wakeMs: 2500 });
  cloud.state.events = [birdEvent("old")];
  const api = new BirdfyApi({ email: "a@b.c", passwordHash: hashPassword("password"), udid: "u", rewriteUrl: cloud.rewriteUrl });
  const config = { ...DEFAULTS, port, pollSeconds: 1, pairing: newPairing(), devices: await api.devices(), animalSensors: true, onNewAnimal: (camera, name) => learned.push([camera, name]) };
  const learned = [], cameraId = createHash("sha256").update(`${config.devices[0].serial}:0`).digest("hex").slice(0, 12);
  config.animals = { [cameraId]: ["House Finch"], other: ["Robin"] };
  const running = await startBridge({ api, config, ffmpeg: FFMPEG, storage, bind: "127.0.0.1", peerOptions: { ...LOCAL_ICE, allowInsecure: true } });
  let stream;
  try {
    const [camera] = running.cameras;
    await until(() => camera.still, 5000, "the last visit's photo");
    const home = await pairHome(port, config.pairing);

    // Stills come from the last visit and leave the camera asleep.
    const still = await home.client.getImage(640, 360, home.camera.aid);
    assert.deepEqual([...still.subarray(0, 2)], [0xff, 0xd8]);
    assert.equal(cloud.state.plays.length, 0);

    // A new visit raises motion.
    assert.equal(Boolean(await home.read(home.motionId)), false);
    cloud.state.events = [birdEvent("new"), ...cloud.state.events];
    await until(() => home.read(home.motionId), 5000, "motion after a new visit");

    // Each kind of animal has a sensor in the camera, named after it: a remembered one, one from the old visit, and a brand new one.
    assert.deepEqual((await home.animals()).map((a) => [a.name, a.present]), [["House Finch", false], ["Blue Jay", true]]);
    cloud.state.events = [birdEvent("newer", "Black-capped Chickadee"), ...cloud.state.events];
    await until(async () => (await home.animals()).some((a) => a.name === "Black-capped Chickadee" && a.present), 5000, "a sensor for a new animal");
    assert.deepEqual(learned, [[cameraId, "Blue Jay"], [cameraId, "Black-capped Chickadee"]]);

    // Live view: the photo first, then the red live picture.
    stream = await home.openStream();
    await until(() => stream.frames.length, 8000, "the first frame");
    const first = stream.frames[0];
    assert.ok(blue(first.rgb), `expected the photo first, got ${first.rgb}`);
    const live = await until(() => stream.frames.find((f) => red(f.rgb)), 20000, "the live picture");
    await new Promise((r) => setTimeout(r, 3000));
    const recent = stream.frames.filter((f) => f.at > Date.now() - 2000);
    assert.ok(recent.length >= 30, `expected about 40 frames in 2 s, got ${recent.length}`);
    assert.ok(recent.every((f) => red(f.rgb)));
    console.log(`${vico ? "VicoHome" : "relay"}: photo after ${first.at - stream.t0} ms, live after ${live.at - stream.t0} ms, ${recent.length / 2} frames/s`);

    // Closing the view lets the camera sleep again, and keeps the last live picture as the still.
    await stream.stop();
    await until(() => !camera.source.run, 8000, "the camera to be released");
    await until(() => cloud.state.streaming === 0, 8000, "the camera to stop streaming");
    if (!vico) assert.equal(cloud.state.closes, 1);
    else assert.deepEqual(cloud.state.commands, ["dataChannelConnected", "startLive"]);
    assert.equal(camera.streams.size + camera.pending.size, 0);
    assert.deepEqual(cloud.state.bad, []);
    await home.client.close();
  } finally {
    stream?.kill();
    await running.close();
    await cloud.close();
    rmSync(storage, { recursive: true, force: true });
  }
}
