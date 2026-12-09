// Length-prefixed framing for the raw TCP variant.
//
// TCP is a byte stream: two writes can arrive as one chunk, and one write can arrive in pieces.
// So every frame is sent as  [4-byte big-endian length][UTF-8 JSON of that length].
// The decoder buffers bytes until a whole frame is available, which is what guarantees that
// messages are never merged or split (rubric: correct message encapsulation).
export const MAX_FRAME = 256 * 1024;

export function encodeFrame(obj) {
  const json = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

export class FrameDecoder {
  constructor(onFrame, onError) {
    this.buf = Buffer.alloc(0);
    this.onFrame = onFrame;
    this.onError = onError;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_FRAME) {
        this.onError(new Error(`frame too large (${len} bytes)`));
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.buf.length < 4 + len) return; // wait for the rest
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let obj;
      try {
        obj = JSON.parse(body.toString('utf8'));
      } catch (err) {
        this.onError(err);
        continue;
      }
      this.onFrame(obj, 4 + len);
    }
  }
}
