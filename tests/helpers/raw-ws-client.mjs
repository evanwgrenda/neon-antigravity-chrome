/**
 * Zero-dependency raw RFC 6455 WebSocket & HTTP test client over node:net.
 * Supports custom Origin headers, raw/unmasked frames, 7/16/64-bit lengths,
 * fragmented continuation frames, ping/pong, and close handshakes.
 */

import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const VALID_TEST_EXT_ID = 'a'.repeat(32);
export const VALID_TEST_ORIGIN = `chrome-extension://${VALID_TEST_EXT_ID}`;

/**
 * Perform a raw HTTP/1.1 request over TCP and return { statusCode, statusLine, headers, body }.
 */
export function rawHttpRequest({ host = '127.0.0.1', port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => {
      const headerLines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Connection: close',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(headerLines.join('\r\n'));
    });

    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks);
      const sepIdx = raw.indexOf('\r\n\r\n');
      const headStr = (sepIdx === -1 ? raw : raw.subarray(0, sepIdx)).toString('utf8');
      const body = sepIdx === -1 ? Buffer.alloc(0) : raw.subarray(sepIdx + 4);
      const lines = headStr.split('\r\n');
      const statusLine = lines[0] || '';
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const statusCode = match ? Number(match[1]) : 0;
      const respHeaders = {};
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon !== -1) {
          const name = lines[i].slice(0, colon).trim().toLowerCase();
          const val = lines[i].slice(colon + 1).trim();
          respHeaders[name] = val;
        }
      }
      const decoded = /chunked/i.test(respHeaders['transfer-encoding'] || '') ? decodeChunked(body) : body;
      resolve({ statusCode, statusLine, headers: respHeaders, body: decoded.toString('utf8'), rawBody: body });
    });
  });
}

/**
 * Decode an HTTP/1.1 chunked transfer-encoded body.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function decodeChunked(buf) {
  const parts = [];
  let offset = 0;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const size = parseInt(buf.subarray(offset, lineEnd).toString('latin1').split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    parts.push(buf.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(parts);
}

/**
 * Build a raw RFC 6455 frame buffer.
 * Supports forcing extended length encodings (forceLenBits: 16 | 64) or overriding declaredLength (for >32MiB DoS tests).
 */
export function buildWsFrame({
  fin = true,
  opcode = 0x1,
  payload = Buffer.alloc(0),
  masked = true,
  maskKey = null,
  forceLenBits = null,
  declaredLength = null,
}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = declaredLength !== null ? declaredLength : buf.length;

  const byte0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let header;
  if (forceLenBits === 64 || len > 65535) {
    header = Buffer.alloc(10);
    header[0] = byte0;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  } else if (forceLenBits === 16 || len >= 126) {
    header = Buffer.alloc(4);
    header[0] = byte0;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(2);
    header[0] = byte0;
    header[1] = maskBit | len;
  }

  if (!masked) {
    return Buffer.concat([header, buf]);
  }

  const key = maskKey ? Buffer.from(maskKey) : crypto.randomBytes(4);
  const maskedBuf = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    maskedBuf[i] = buf[i] ^ key[i & 3];
  }
  return Buffer.concat([header, key, maskedBuf]);
}

/**
 * Raw WebSocket client supporting upgrade inspection + full frame parsing.
 */
export class RawWsClient extends EventEmitter {
  constructor(socket, initialBuffer = Buffer.alloc(0)) {
    super();
    this.socket = socket;
    this.buffer = initialBuffer;
    this.closed = false;
    this.closeCode = null;
    this.closeReason = '';
    this._fragOpcode = null;
    this._fragChunks = [];
    this._messageQueue = [];
    this._messageWaiters = [];
    this._frameQueue = [];
    this._frameWaiters = [];
    this._closePromise = new Promise((resolve) => {
      this._resolveClose = resolve;
    });

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._drain();
    });
    socket.on('error', (err) => {
      this.emit('error', err);
    });
    socket.on('close', () => {
      this.closed = true;
      this._resolveClose({ code: this.closeCode, reason: this.closeReason });
      for (const w of this._messageWaiters.splice(0)) {
        w.reject(new Error(`WebSocket closed (code=${this.closeCode}) before message arrived`));
      }
      for (const w of this._frameWaiters.splice(0)) {
        w.reject(new Error(`WebSocket closed (code=${this.closeCode}) before frame arrived`));
      }
      this.emit('close', this.closeCode, this.closeReason);
    });

    if (this.buffer.length > 0) {
      queueMicrotask(() => this._drain());
    }
  }

  static connect({
    host = '127.0.0.1',
    port,
    path = '/ws',
    origin = VALID_TEST_ORIGIN,
    extraHeaders = {},
  }) {
    return new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto
        .createHash('sha1')
        .update(wsKey + WS_GUID)
        .digest('base64');

      const socket = net.connect({ host, port }, () => {
        const hdrs = {
          Host: `${host}:${port}`,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': wsKey,
          'Sec-WebSocket-Version': '13',
          ...extraHeaders,
        };
        if (origin !== undefined && origin !== null) {
          hdrs.Origin = origin;
        }
        const lines = [
          `GET ${path} HTTP/1.1`,
          ...Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`),
          '',
          '',
        ];
        socket.write(lines.join('\r\n'));
      });

      let raw = Buffer.alloc(0);
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onData = (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        const sepIdx = raw.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        cleanup();

        const headStr = raw.subarray(0, sepIdx).toString('utf8');
        const rest = raw.subarray(sepIdx + 4);
        const lines = headStr.split('\r\n');
        const statusLine = lines[0] || '';
        const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        const statusCode = match ? Number(match[1]) : 0;
        const respHeaders = {};
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i].indexOf(':');
          if (c !== -1) {
            respHeaders[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
          }
        }

        if (statusCode !== 101) {
          socket.destroy();
          resolve({ ok: false, statusCode, headers: respHeaders, body: rest.toString('utf8') });
          return;
        }

        if (respHeaders['sec-websocket-accept'] !== expectedAccept) {
          socket.destroy();
          reject(new Error(`Invalid Sec-WebSocket-Accept: ${respHeaders['sec-websocket-accept']}`));
          return;
        }

        const client = new RawWsClient(socket, rest);
        resolve({ ok: true, statusCode, headers: respHeaders, client });
      };
      const cleanup = () => {
        socket.off('data', onData);
        socket.off('error', onError);
      };
      socket.on('data', onData);
      socket.on('error', onError);
    });
  }

  _drain() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.buffer.length < offset + payloadLen) return;
      let payload = this.buffer.subarray(offset, offset + payloadLen);
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        const unmasked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }

      const frame = { fin, opcode, masked, payload };
      this._pushFrame(frame);

      if (opcode === 0x8) {
        if (payload.length >= 2) {
          this.closeCode = payload.readUInt16BE(0);
          this.closeReason = payload.subarray(2).toString('utf8');
        }
        this.emit('closeFrame', this.closeCode, this.closeReason);
        continue;
      }
      if (opcode === 0x9) {
        this.emit('ping', payload);
        continue;
      }
      if (opcode === 0xA) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          const text = opcode === 0x1 ? payload.toString('utf8') : payload;
          this._pushMessage(text);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0x0) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const text = this._fragOpcode === 0x1 ? full.toString('utf8') : full;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._pushMessage(text);
        }
      }
    }
  }

  _pushFrame(frame) {
    if (this._frameWaiters.length > 0) {
      const w = this._frameWaiters.shift();
      w.resolve(frame);
    } else {
      this._frameQueue.push(frame);
    }
    this.emit('frame', frame);
  }

  _pushMessage(msg) {
    if (this._messageWaiters.length > 0) {
      const w = this._messageWaiters.shift();
      w.resolve(msg);
    } else {
      this._messageQueue.push(msg);
    }
    this.emit('message', msg);
  }

  sendRaw(buf) {
    this.socket.write(buf);
  }

  /** Discard all previously received raw frames so nextFrame() only sees new ones. */
  clearFrames() {
    this._frameQueue = [];
  }

  sendText(text, opts = {}) {
    this.socket.write(buildWsFrame({ fin: true, opcode: 0x1, payload: Buffer.from(text, 'utf8'), ...opts }));
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj));
  }

  sendPing(payload = Buffer.from('ping')) {
    this.socket.write(buildWsFrame({ fin: true, opcode: 0x9, payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload) }));
  }

  sendClose(code = 1000, reason = '') {
    const rBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + rBuf.length);
    payload.writeUInt16BE(code, 0);
    rBuf.copy(payload, 2);
    this.socket.write(buildWsFrame({ fin: true, opcode: 0x8, payload }));
  }

  nextMessage(timeoutMs = 5000) {
    if (this._messageQueue.length > 0) {
      return Promise.resolve(this._messageQueue.shift());
    }
    if (this.closed) {
      return Promise.reject(new Error(`WebSocket already closed (code=${this.closeCode})`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._messageWaiters.indexOf(waiter);
        if (idx !== -1) this._messageWaiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
      }, timeoutMs);
      const waiter = {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this._messageWaiters.push(waiter);
    });
  }

  async nextJson(timeoutMs = 5000) {
    const text = await this.nextMessage(timeoutMs);
    return JSON.parse(text);
  }

  nextFrame(predicate = () => true, timeoutMs = 5000) {
    const idx = this._frameQueue.findIndex(predicate);
    if (idx !== -1) {
      return Promise.resolve(this._frameQueue.splice(idx, 1)[0]);
    }
    if (this.closed) {
      return Promise.reject(new Error(`WebSocket already closed (code=${this.closeCode})`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const wIdx = this._frameWaiters.indexOf(waiter);
        if (wIdx !== -1) this._frameWaiters.splice(wIdx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS frame`));
      }, timeoutMs);
      const waiter = {
        resolve: (frame) => {
          if (predicate(frame)) {
            clearTimeout(timer);
            resolve(frame);
          } else {
            this._frameQueue.push(frame);
            this._frameWaiters.push(waiter);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this._frameWaiters.push(waiter);
    });
  }

  waitForClose(timeoutMs = 5000) {
    return Promise.race([
      this._closePromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS close`)), timeoutMs)
      ),
    ]);
  }

  destroy() {
    this.socket.destroy();
  }
}
