import test from "node:test";
import { wholeChain } from "./e2e.js";
test("Birdfy relay camera, all the way to Apple Home", { timeout: 60_000 }, () => wholeChain({ vico: false, port: 47201 }));
