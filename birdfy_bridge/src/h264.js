// Turns H.264 RTP packets (RFC 6184) into an Annex B byte stream for ffmpeg.
const START = Buffer.from([0, 0, 0, 1]);
const REORDER_LIMIT = 64; // packets to wait for a missing one before giving up on it
const newer = (a, b) => ((a - b) & 0xffff) < 0x8000 && a !== b;

export class H264Assembler {
  /** onData(buffer) gets whole NAL units; onLoss() is called when a keyframe is needed. */
  constructor({ onData, onLoss = () => {} }) {
    this.onData = onData;
    this.onLoss = onLoss;
    this.waiting = new Map();
    this.next = null;
    this.fragment = null;
    this.started = false; // true once SPS, and then an IDR picture, have come through
    this.params = new Map();
  }

  push(seq, payload) {
    if (this.next === null) this.next = seq;
    if (newer(this.next, seq)) return; // late or duplicate
    this.waiting.set(seq, payload);
    if (!this.waiting.has(this.next) && this.waiting.size > REORDER_LIMIT) {
      this.lose();
      let first = null;
      for (const s of this.waiting.keys()) if (first === null || newer(first, s)) first = s;
      this.next = first;
    }
    while (this.waiting.has(this.next)) {
      const p = this.waiting.get(this.next);
      this.waiting.delete(this.next);
      this.next = (this.next + 1) & 0xffff;
      this.unpack(p);
    }
  }

  lose() {
    this.fragment = null;
    this.started = false; // skip damaged pictures until the next keyframe
    this.onLoss();
  }

  unpack(p) {
    if (p.length < 2) return; // padding
    const type = p[0] & 31;
    if (type >= 1 && type <= 23) return this.nal(p);
    if (type === 24) { // STAP-A: several small units in one packet
      for (let i = 1; i + 2 <= p.length;) {
        const size = p.readUInt16BE(i);
        if (!size || i + 2 + size > p.length) return;
        this.nal(p.subarray(i + 2, i + 2 + size));
        i += 2 + size;
      }
    } else if (type === 28) { // FU-A: one large unit over several packets
      const start = p[1] & 0x80, end = p[1] & 0x40;
      if (start) this.fragment = [Buffer.from([(p[0] & 0xe0) | (p[1] & 31)])];
      if (!this.fragment) return;
      this.fragment.push(p.subarray(2));
      if (end) {
        const whole = Buffer.concat(this.fragment);
        this.fragment = null;
        this.nal(whole);
      }
    }
  }

  nal(unit) {
    const type = unit[0] & 31;
    if (type === 7 || type === 8) this.params.set(type, Buffer.from(unit));
    if (!this.started) {
      if (type !== 5 || !this.params.has(7) || !this.params.has(8)) return;
      this.started = true;
      this.onData(Buffer.concat([START, this.params.get(7), START, this.params.get(8)]));
    }
    this.onData(Buffer.concat([START, unit]));
  }
}
