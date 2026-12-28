// Loaded with --import: sends a child process's Birdfy requests to the fake cloud.
const real = globalThis.fetch;
globalThis.fetch = (u, init) => real(String(u).replace(/^https:\//, process.env.FAKE_CLOUD), init);
