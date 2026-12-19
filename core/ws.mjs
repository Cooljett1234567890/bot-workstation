// Minimal RFC6455 WebSocket server (no deps). Server -> client text frames only,
// client -> server text frames are decoded for UI commands.
import crypto from "node:crypto";

export function upgrade(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return null;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const client = new WsClient(socket);
  return client;
}

class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.alive = true;
    this.onmessage = null;
    this.onclose = null;
    this.notifiedClose = false;
    socket.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.drain();
    });
    socket.on("end", () => {
      this.alive = false;
      try { socket.end(); } catch {}
      this.notifyClose();
    });
    socket.on("close", () => {
      this.alive = false;
      this.notifyClose();
    });
    socket.on("error", () => {
      this.alive = false;
      this.notifyClose();
    });
    socket.setNoDelay(true);
  }
  notifyClose() {
    if (this.notifiedClose) return;
    this.notifiedClose = true;
    try { this.onclose?.(); } catch {}
  }
  get buffered() {
    return this.socket?.writableLength || 0;
  }
  drain() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = b1 & 0x80;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      }
      this.buf = this.buf.subarray(off + maskLen + len);
      if (opcode === 8) return this.close();
      if (opcode === 9) return this.write(0x0a, payload);
      if (opcode === 1 && this.onmessage) {
        try {
          this.onmessage(payload.toString("utf8"));
        } catch {}
      }
    }
  }
  write(opcode, payload) {
    if (!this.alive) return;
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.alive = false;
      this.notifyClose();
    }
  }
  send(obj) {
    this.write(0x01, Buffer.from(JSON.stringify(obj)));
  }
  close(code = 1000, reason = "") {
    if (this.alive) {
      const b = Buffer.alloc(2 + Buffer.byteLength(String(reason)));
      b.writeUInt16BE(Number(code) || 1000, 0);
      b.write(String(reason), 2);
      this.write(0x08, b);
    }
    this.alive = false;
    try {
      this.socket.end();
    } catch {}
    this.notifyClose();
  }
}
