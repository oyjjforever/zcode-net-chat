// A small WebSocket client (RFC 6455) on node:http(s): the one piece Feishu's long connection
// needs that Node 18 has no built-in for. Written for that server and nothing else — outbound
// frames are always whole and masked, inbound frames of any length are reassembled across
// continuation frames, ping is answered with pong, and close is a handshake. No extensions.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export class WsConnection {
  constructor(url, { headers = {}, handshakeTimeoutMs = 15_000 } = {}) {
    this.url = new URL(url);
    this.headers = headers;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.handlers = { open: [], text: [], binary: [], close: [], error: [] };
  }

  on(event, handler) {
    (this.handlers[event] ??= []).push(handler);
    return this;
  }

  emit(event, ...args) {
    for (const handler of this.handlers[event] ?? []) {
      try {
        handler(...args);
      } catch {
        // A handler's failure is not the connection's.
      }
    }
  }

  connect() {
    return new Promise((resolve, reject) => {
      const secure = this.url.protocol === "wss:";
      const key = randomBytes(16).toString("base64");
      const request = (secure ? https : http).request({
        hostname: this.url.hostname,
        port: this.url.port || (secure ? 443 : 80),
        path: `${this.url.pathname}${this.url.search}`,
        method: "GET",
        headers: {
          ...this.headers,
          Host: this.url.host,
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
      });
      const timer = setTimeout(() => {
        request.destroy();
        reject(new Error("websocket handshake timed out"));
      }, this.handshakeTimeoutMs);
      request.on("upgrade", (response, socket, head) => {
        clearTimeout(timer);
        const expected = createHash("sha1").update(`${key}${GUID}`, "utf8").digest("base64");
        if (response.headers["sec-websocket-accept"] !== expected) {
          socket.destroy();
          reject(new Error("websocket handshake: bad Sec-WebSocket-Accept"));
          return;
        }
        this.socket = socket;
        socket.setNoDelay(true);
        socket.on("data", (chunk) => this.onData(chunk));
        socket.on("error", (error) => this.emit("error", error));
        socket.on("close", () => this.finish(1006, "socket closed"));
        socket.on("end", () => this.finish(1006, "socket ended"));
        if (head?.length) this.onData(head);
        this.emit("open");
        resolve();
      });
      request.on("response", (response) => {
        clearTimeout(timer);
        reject(new Error(`websocket handshake: server answered ${response.statusCode}`));
      });
      request.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      request.end();
    });
  }

  /** Sends one whole frame. `opcode` defaults to binary (2); text is 1, control frames pass theirs. */
  send(data, { opcode = 0x2 } = {}) {
    if (!this.socket || this.socket.destroyed || this.closed) return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const mask = randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
    return true;
  }

  close(code = 1000, reason = "") {
    if (this.closed || !this.socket) return;
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 120);
    const body = Buffer.concat([Buffer.from([code >> 8, code & 255]), reasonBuf]);
    const mask = randomBytes(4);
    const frame = Buffer.alloc(2 + 4 + body.length);
    frame[0] = 0x88;
    frame[1] = 0x80 | body.length;
    mask.copy(frame, 2);
    for (let i = 0; i < body.length; i++) frame[6 + i] = body[i] ^ mask[i & 3];
    try {
      this.socket.write(frame);
    } catch {
      // Already gone.
    }
    // Give the peer a moment to echo the close frame, then drop the socket.
    const socket = this.socket;
    setTimeout(() => socket.destroy(), 1500).unref?.();
  }

  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;
      this.handle(frame);
    }
  }

  /** One complete frame off the buffer, or null until the rest of it has arrived. */
  readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return null;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME_BYTES)) throw new Error("websocket frame too large");
      length = Number(big);
      offset = 10;
    }
    const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    if (buf.length < offset + length) return null;
    const payload = Buffer.from(buf.subarray(offset, offset + length));
    if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }

  handle({ fin, opcode, payload }) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      if (!this.closed) this.close(code);
      this.socket?.destroy();
      this.finish(code, payload.subarray(2).toString("utf8"));
      return;
    }
    if (opcode === 0x9) {
      this.send(payload, { opcode: 0xa });
      return;
    }
    if (opcode === 0xa) return;
    if (opcode !== 0x0) this.fragmentOpcode = opcode;
    this.fragments.push(payload);
    if (!fin) return;
    const whole = Buffer.concat(this.fragments);
    const kind = this.fragmentOpcode;
    this.fragments = [];
    this.fragmentOpcode = 0;
    if (kind === 0x1) this.emit("text", whole.toString("utf8"));
    else this.emit("binary", whole);
  }

  finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }
}
