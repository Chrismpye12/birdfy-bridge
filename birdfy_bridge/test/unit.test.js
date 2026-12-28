import assert from "node:assert/strict";
import test from "node:test";
import { BirdfyApi, BirdfyAuthError, BirdfyUnsupportedError, hashPassword, parseDevice, parseEvent } from "../src/birdfy-api.js";
import { AnimalSensors, newPairing, VisitWatcher } from "../src/bridge.js";
import { H264Assembler } from "../src/h264.js";
import { vicoPacket, vicoSignalUrl } from "../src/live.js";
import { birdEvent, fakeCloud } from "./fake-cloud.js";

const S = Buffer.from([0, 0, 0, 1]);
const SPS = Buffer.from([0x67, 1, 2]), PPS = Buffer.from([0x68, 3]), IDR = Buffer.from([0x65, 9, 9]), P = Buffer.from([0x41, 7, 7]);
const stap = Buffer.concat([Buffer.from([0x78, 0, 3]), SPS, Buffer.from([0, 2]), PPS]);
function assemble(packets) {
  const out = []; let losses = 0;
  const a = new H264Assembler({ onData: (d) => out.push(d), onLoss: () => losses++ });
  for (const [seq, p] of packets) a.push(seq, p);
  return { bytes: Buffer.concat(out), losses };
}

test("H.264: starts at a keyframe, joins fragments, sorts packets, survives the sequence wrap", () => {
  const want = Buffer.concat([S, SPS, S, PPS, S, IDR, S, P]);
  const fu1 = Buffer.from([0x7c, 0x85, 9]), fu2 = Buffer.from([0x7c, 0x45, 9]);
  assert.deepEqual(assemble([[65533, P], [65534, stap], [0, fu2], [65535, fu1], [1, P], [1, P]]).bytes, want);
});

test("H.264: after a lost packet it asks for a keyframe and skips damaged pictures", () => {
  const packets = [[0, stap], [1, IDR]];
  for (let i = 3; i < 80; i++) packets.push([i, P]);
  packets.push([80, IDR], [81, P]);
  const { bytes, losses } = assemble(packets);
  assert.equal(losses, 1);
  assert.deepEqual(bytes, Buffer.concat([S, SPS, S, PPS, S, IDR, S, SPS, S, PPS, S, IDR, S, P]));
});

test("devices and visits are read correctly", () => {
  assert.equal(parseDevice({ serialNumber: 1, productCode: "N11", iotEndpoint: "x" }).lenses, 2);
  assert.equal(parseDevice({ serialNumber: 1, addxSn: "a", iotEndpoint: "x" }).isVico, false);
  assert.equal(parseDevice({ serialNumber: 1, addxSn: "a", onAddx: true }).isVico, true);
  assert.equal(parseDevice({}), null);
  const e = parseEvent(birdEvent("1"));
  assert.deepEqual([e.isBird, e.species], [true, "Blue Jay"]);
  assert.equal(parseEvent({ id: 2, time: 1_700_000_000, description: "not json" }).isBird, false);
});

test("the VicoHome token and ticket only go to VicoHome", () => {
  const t = { signalServer: "wss://a.vicohome.io", groupId: "g", id: "i", traceId: "t", time: 1, sign: "s&accessToken=x" };
  assert.match(vicoSignalUrl(t), /^wss:\/\/a\.vicohome\.io\/g\/viewer\/i\?/);
  for (const bad of ["ws://a.vicohome.io", "wss://evil.example", "wss://vicohome.io.evil.example"]) assert.throws(() => vicoSignalUrl({ ...t, signalServer: bad }));
  const p = vicoPacket({ a: 1 }, 258);
  assert.deepEqual([...p.subarray(0, 12)], [0xab, 0xcd, 0x18, 0, 1, 2, 0, 0, 0, 0, 0, 7]);
});

test("pairing codes have Apple's format", () => {
  for (let i = 0; i < 200; i++) {
    const p = newPairing();
    assert.match(p.pincode, /^\d{3}-\d{2}-\d{3}$/);
    assert.match(p.username, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
    assert.match(p.setupID, /^[0-9A-Z]{4}$/);
  }
});

test("cloud: signs in once, renews an expired session, stops after a wrong password", async () => {
  const cloud = await fakeCloud();
  try {
    const api = new BirdfyApi({ email: "a@b.c", passwordHash: hashPassword("password"), udid: "u", rewriteUrl: cloud.rewriteUrl });
    await Promise.all([api.devices(), api.events("S1"), api.events("S1")]);
    assert.equal(cloud.state.logins, 1);
    cloud.state.expireOnce = true;
    assert.equal((await api.devices())[0].name, "Garden");
    assert.equal(cloud.state.logins, 2);
    const wrong = new BirdfyApi({ email: "a@b.c", passwordHash: hashPassword("nope"), udid: "u", rewriteUrl: cloud.rewriteUrl });
    await assert.rejects(wrong.devices(), BirdfyAuthError);
    await assert.rejects(wrong.devices(), BirdfyAuthError);
    assert.equal(cloud.state.logins, 3, "a rejected password must not be tried again");
    assert.deepEqual(cloud.state.bad, []);
  } finally { await cloud.close(); }
});

test("cloud: an Agora-only camera gives a clear error", async () => {
  const cloud = await fakeCloud({ provider: "AGORA_RTC" });
  try {
    const api = new BirdfyApi({ email: "a@b.c", passwordHash: hashPassword("password"), udid: "u", rewriteUrl: cloud.rewriteUrl });
    await assert.rejects(api.relayStart("S1", 0), BirdfyUnsupportedError);
  } finally { await cloud.close(); }
});

test("animals: birds and other visitors get a name, people and unknown birds don't", () => {
  const event = (...groups) => parseEvent({ id: "1", time: 1, description: { aiLabels: { 0: groups } } });
  const objects = (...names) => names.map((desc) => ({ desc }));
  assert.equal(event({ name: "bird", objects: objects("Bird", "Blue Jay") }).species, "Blue Jay");
  assert.equal(event({ name: "bird", objects: objects("Unknown bird") }).species, null);
  assert.equal(event({ name: "bird", objects: objects("Unknown bird") }).isBird, true);
  assert.deepEqual([event({ name: "squirrel", objects: [{}] })].map((e) => [e.species, e.isBird]), [["squirrel", false]]);
  assert.equal(event({ name: "animal", objects: objects("Squirrel") }).species, "Squirrel");
  assert.equal(event({ name: "person", objects: objects("Person") }).species, null);
  assert.equal(AnimalSensors.cleanName("black-capped chickadee (male)"), "Black-capped chickadee male");
  assert.equal(AnimalSensors.cleanName("Steller\u2019s Jay"), "Steller's Jay");
  assert.equal(AnimalSensors.cleanName("--"), "");
});

test("animals: a squirrel reaches its own sensor but not a camera that is only for birds", async () => {
  let events = [parseEvent(birdEvent("old", "Blue Jay"))];
  const log = [];
  const w = new VisitWatcher({
    api: { events: async () => events, eventPhoto: async () => null }, device: { serial: "S1", name: "Garden" }, birdsOnly: true, seconds: 60,
    cameras: [{ setStill: async () => {}, motion: () => log.push("camera") }],
    animals: { visit: (name, { quiet }) => log.push(quiet ? `(${name})` : name) },
  });
  await w.poll();
  events = [parseEvent({ id: "s", time: 1, description: { aiLabels: { 0: [{ name: "squirrel", objects: [{}] }] } } }), ...events];
  await w.poll();
  assert.deepEqual(log, ["(Blue Jay)", "squirrel"]);
  events = [parseEvent(birdEvent("b1", "House Finch")), parseEvent(birdEvent("b2", "House Finch")), ...events];
  await w.poll();
  assert.deepEqual(log.slice(2), ["camera", "House Finch"]);
});

test("visits: old ones stay quiet, a new bird counts once, other motion doesn't count", async () => {
  let events = [parseEvent(birdEvent("old"))];
  const calls = [], visits = [];
  const cam = { setStill: async () => calls.push("photo"), motion: () => calls.push("motion") };
  const api = { events: async () => events, eventPhoto: async () => Buffer.from("x") };
  const w = new VisitWatcher({ api, device: { serial: "S1", name: "Garden" }, cameras: [cam], birdsOnly: true, seconds: 60, onVisit: (v) => visits.push(v.species) });
  await w.poll();
  assert.deepEqual(calls, ["photo"]);
  events = [parseEvent(birdEvent("new")), parseEvent({ id: "cat", time: 1 }), ...events];
  await w.poll();
  await w.poll();
  assert.deepEqual(calls, ["photo", "photo", "motion"], "the photo comes before the notification");
  assert.deepEqual(visits, ["Blue Jay"]);
});
