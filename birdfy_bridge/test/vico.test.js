import test from "node:test";
import { wholeChain } from "./e2e.js";
test("VicoHome camera, all the way to Apple Home", { timeout: 60_000 }, () => wholeChain({ vico: true, port: 47202 }));
