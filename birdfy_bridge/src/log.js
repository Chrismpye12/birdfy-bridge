// Plain log lines. Never pass tokens, passwords, links or SDP to these.
const line = (level, args) => console.log(`${new Date().toISOString()} ${level} ${args.join(" ")}`);
export const log = {
  info: (...a) => line("INFO ", a),
  warn: (...a) => line("WARN ", a),
  debug: (...a) => { if (process.env.BIRDFY_DEBUG) line("DEBUG", a); },
};
