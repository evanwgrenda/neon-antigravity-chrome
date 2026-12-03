/**
 * Antigravity Chrome — Zero-Dependency RFC 6455 WebSocket & Health HTTP Server
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1 by default (configurable host/port, supports port 0).
 * - GET /health returns JSON status with NO CORS headers and NEVER exposes auth tokens.
 * - WebSocket Upgrade strictly enforces path === '/ws' (404 otherwise) and
 *   isValidChromeExtensionOrigin(Origin) (403 Forbidden otherwise).
 * - Enforces RFC 6455 client-to-server masking (close 1002 if unmasked),
 *   multi-frame continuation reassembly, Ping/Pong/Close control frames,
 *   and hard MAX_WS_PAYLOAD_BYTES cap (close 1009).
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  WS_PATH,
  HEALTH_PATH,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  isValidChromeExtensionOrigin,
} from '../shared/protocol.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_OPCODES = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

export const WS_READY_STATES = Object.freeze({
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
});

/**
 * Compute RFC 6455 Sec-WebSocket-Accept header value.
 * @param {string} secWebSocketKey
 * @returns {string}
 */
export function computeWebSocketAccept(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey.trim()}${WS_GUID}`, 'latin1')
    .digest('base64');
}

/**
 * Encode a server-to-client (unmasked) RFC 6455 WebSocket frame.
 * Returns { header, payload } to avoid unnecessary copies of large payloads.
 * @param {number} opcode
 * @param {Buffer} payload
 * @param {boolean} [fin]
 * @returns {{ header: Buffer, payload: Buffer }}
 */
export function encodeWsFrameParts(opcode, payload = Buffer.alloc(0), fin = true) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = payloadBuf.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return { header, payload: payloadBuf };
}

/**
 * Encode a server-to-client RFC 6455 WebSocket frame into a single Buffer.
 * @param {number} opcode
 * @param {Buffer} [payload]
 * @param {boolean} [fin]
 * @returns {Buffer}
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), fin = true) {
  const { header, payload: body } = encodeWsFrameParts(opcode, payload, fin);
  return body.length > 0 ? Buffer.concat([header, body], header.length + body.length) : header;
}

/**
 * Validate RFC 6455 close status codes that may be sent on the wire.
 * @param {number} code
 * @returns {boolean}
 */
function isValidWireCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

/**
 * Fast, endianness-agnostic 32-bit word XOR unmasking for RFC 6455 client frames.
 * ~6-10x faster than byte-by-byte branched XOR on multi-megabyte screenshot frames.
 * @param {Buffer} buf
 * @param {number} mask0
 * @param {number} mask1
 * @param {number} mask2
 * @param {number} mask3
 */
function unmaskBuffer(buf, mask0, mask1, mask2, mask3) {
  const len = buf.length;
  if (len === 0) return;

  if (len >= 16) {
    const alignOffset = (4 - (buf.byteOffset & 3)) & 3;
    let i = 0;
    for (; i < alignOffset; i++) {
      const m = i & 3;
      buf[i] ^= m === 0 ? mask0 : m === 1 ? mask1 : m === 2 ? mask2 : mask3;
    }

    // Rotate 4-byte mask into native byte order at aligned offset
    const m0 = alignOffset === 0 ? mask0 : alignOffset === 1 ? mask1 : alignOffset === 2 ? mask2 : mask3;
    const m1 = alignOffset === 0 ? mask1 : alignOffset === 1 ? mask2 : alignOffset === 2 ? mask3 : mask0;
    const m2 = alignOffset === 0 ? mask2 : alignOffset === 1 ? mask3 : alignOffset === 2 ? mask0 : mask1;
    const m3 = alignOffset === 0 ? mask3 : alignOffset === 1 ? mask0 : alignOffset === 2 ? mask1 : mask2;
    const maskWordBuf = new Uint8Array(4);
    maskWordBuf[0] = m0;
    maskWordBuf[1] = m1;
    maskWordBuf[2] = m2;
    maskWordBuf[3] = m3;
    const mask32 = new Uint32Array(maskWordBuf.buffer)[0];

    const wordCount = (len - i) >>> 2;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset + i, wordCount);
    for (let w = 0; w < wordCount; w++) {
      u32[w] ^= mask32;
    }

    i += wordCount << 2;
    for (; i < len; i++) {
      const m = i & 3;
      buf[i] ^= m === 0 ? mask0 : m === 1 ? mask1 : m === 2 ? mask2 : mask3;
    }
    return;
  }

  for (let i = 0; i < len; i++) {
    const m = i & 3;
    buf[i] ^= m === 0 ? mask0 : m === 1 ? mask1 : m === 2 ? mask2 : mask3;
  }
}

/**
 * Efficient byte queue for incremental TCP frame parsing without O(n^2) concatenation.
 */
class ByteQueue {
  constructor() {
    /** @type {Buffer[]} */
    this.chunks = [];
    this.length = 0;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /**
   * Ensure at least `count` contiguous bytes are available at the front of `chunks[0]`.
   * @param {number} count
   * @returns {Buffer | null}
   */
  peekContiguous(count) {
    if (this.length < count) return null;
    if (count === 0) return Buffer.alloc(0);
    if (this.chunks[0].length >= count) {
      return this.chunks[0];
    }
    // Coalesce just enough chunks to cover `count` bytes
    let acc = 0;
    let takeCount = 0;
    while (takeCount < this.chunks.length && acc < count) {
      acc += this.chunks[takeCount].length;
      takeCount += 1;
    }
    const merged = Buffer.concat(this.chunks.slice(0, takeCount), acc);
    this.chunks.splice(0, takeCount, merged);
    return merged;
  }

  /**
   * Consume exactly `count` bytes.
   * Fast path: zero-copy slice when the front chunk covers all `count` bytes.
   * Multi-chunk path: single allocation + linear copy.
   * @param {number} count
   * @returns {Buffer}
   */
  consume(count) {
    if (count === 0) return Buffer.alloc(0);
    if (count > this.length) {
      throw new RangeError('ByteQueue underflow');
    }

    const first = this.chunks[0];
    if (first.length === count) {
      this.chunks.shift();
      this.length -= count;
      return first;
    }
    if (first.length > count) {
      const out = first.subarray(0, count);
      this.chunks[0] = first.subarray(count);
      this.length -= count;
      return out;
    }

    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const head = this.chunks[0];
      const need = count - written;
      if (head.length <= need) {
        head.copy(out, written, 0, head.length);
        written += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, written, 0, need);
        this.chunks[0] = head.subarray(need);
        written += need;
      }
    }
    this.length -= count;
    return out;
  }

  /**
   * Discard `count` bytes from the front.
   * @param {number} count
   */
  skip(count) {
    let remaining = count;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= remaining) {
        remaining -= head.length;
        this.length -= head.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = head.subarray(remaining);
        this.length -= remaining;
        remaining = 0;
      }
    }
  }

  clear() {
    this.chunks = [];
    this.length = 0;
  }
}

let nextConnectionId = 1;

/**
 * Represents a single RFC 6455 WebSocket connection on the server side.
 *
 * Events:
 * - 'message' (data: string | Buffer, isBinary: boolean)
 * - 'ping'    (payload: Buffer)
 * - 'pong'    (payload: Buffer)
 * - 'close'   (code: number, reason: string)
 * - 'error'   (err: Error)
 */
export class WsConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {object} [options]
   * @param {string} [options.origin]
   * @param {number} [options.maxPayloadBytes]
   */
  constructor(socket, options = {}) {
    super();
    this.id = `ws_${nextConnectionId++}`;
    this.socket = socket;
    this.origin = options.origin || '';
    this.remoteAddress = socket.remoteAddress || '';
    this.maxPayloadBytes =
      typeof options.maxPayloadBytes === 'number' && options.maxPayloadBytes > 0
        ? options.maxPayloadBytes
        : MAX_WS_PAYLOAD_BYTES;

    this.readyState = WS_READY_STATES.OPEN;
    this._queue = new ByteQueue();
    this._pendingFrameLen = 0;
    this._fragmentOpcode = null;
    /** @type {Buffer[]} */
    this._fragmentChunks = [];
    this._fragmentBytes = 0;

    this._closeSent = false;
    this._closeEmitted = false;
    this._closeCode = 1006;
    this._closeReason = '';
    this._destroyTimer = null;

    socket.setNoDelay?.(true);

    this._onData = this._handleData.bind(this);
    this._onEnd = this._handleSocketEnd.bind(this);
    this._onClose = this._handleSocketClose.bind(this);
    this._onError = this._handleSocketError.bind(this);

    socket.on('data', this._onData);
    socket.on('end', this._onEnd);
    socket.on('close', this._onClose);
    socket.on('error', this._onError);
  }

  get isOpen() {
    return this.readyState === WS_READY_STATES.OPEN && !this.socket.destroyed;
  }

  /**
   * Feed initial buffered bytes received on the HTTP upgrade event.
   * @param {Buffer} head
   */
  ingestHead(head) {
    if (head && head.length > 0 && this.readyState === WS_READY_STATES.OPEN) {
      this._handleData(head);
    }
  }

  /**
   * Send a text (string) or binary (Buffer/Uint8Array) WebSocket message.
   * Text frames use single-allocation direct UTF-8 encoding (header + payload in one buffer).
   * @param {string | Buffer | Uint8Array} data
   * @returns {boolean}
   */
  send(data) {
    if (!this.isOpen) return false;
    if (typeof data === 'string') {
      return this._writeTextFrame(data);
    }
    if (Buffer.isBuffer(data)) {
      return this._writeFrame(WS_OPCODES.BINARY, data);
    }
    if (data instanceof Uint8Array) {
      return this._writeFrame(WS_OPCODES.BINARY, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }
    throw new TypeError('WsConnection.send expects a string, Buffer, or Uint8Array');
  }

  /**
   * Serialize and send a JSON text frame.
   * @param {unknown} obj
   * @returns {boolean}
   */
  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  /**
   * Send an RFC 6455 Ping control frame (payload max 125 bytes).
   * @param {Buffer | string} [payload]
   * @returns {boolean}
   */
  ping(payload = Buffer.alloc(0)) {
    if (!this.isOpen) return false;
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
    if (buf.length > 125) {
      throw new RangeError('WebSocket Ping payload must be <= 125 bytes');
    }
    return this._writeFrame(WS_OPCODES.PING, buf);
  }

  /**
   * Send an RFC 6455 Pong control frame (payload max 125 bytes).
   * @param {Buffer | string} [payload]
   * @returns {boolean}
   */
  pong(payload = Buffer.alloc(0)) {
    if (this.readyState === WS_READY_STATES.CLOSED || this.socket.destroyed) return false;
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
    return this._writeFrame(WS_OPCODES.PONG, buf.subarray(0, 125));
  }

  /**
   * Initiate or respond to a clean RFC 6455 Close handshake.
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code = WS_CLOSE_CODES.NORMAL, reason = '') {
    if (this.readyState === WS_READY_STATES.CLOSED) return;

    const reasonStr = typeof reason === 'string' ? reason : '';
    if (!this._closeSent) {
      this._closeSent = true;
      this.readyState = WS_READY_STATES.CLOSING;
      this._closeCode = code;
      this._closeReason = reasonStr;

      let payload;
      if (isValidWireCloseCode(code)) {
        let reasonBuf = Buffer.from(reasonStr, 'utf8');
        if (reasonBuf.length > 123) {
          reasonBuf = reasonBuf.subarray(0, 123);
        }
        payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
      } else {
        payload = Buffer.alloc(0);
      }

      this._writeFrame(WS_OPCODES.CLOSE, payload);
    }

    this._queue.clear();
    this._resetFragments();

    if (!this.socket.destroyed) {
      try {
        this.socket.end();
      } catch {
        // Ignore end errors on closing socket
      }
      if (!this._destroyTimer) {
        this._destroyTimer = setTimeout(() => {
          this._destroyTimer = null;
          if (!this.socket.destroyed) {
            this.socket.destroy();
          }
        }, 300);
        this._destroyTimer.unref?.();
      }
    }
  }

  /**
   * Immediately destroy the underlying TCP socket without a Close handshake.
   */
  terminate() {
    this._clearDestroyTimer();
    this._queue.clear();
    this._resetFragments();
    this.readyState = WS_READY_STATES.CLOSED;
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this._emitCloseOnce(this._closeCode, this._closeReason);
  }

  /**
   * Single-allocation server-to-client text frame writer.
   * Encodes RFC 6455 header + UTF-8 text directly into one contiguous Buffer.
   * @param {string} text
   * @returns {boolean}
   */
  _writeTextFrame(text) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    try {
      const byteLen = Buffer.byteLength(text, 'utf8');
      const headerLen = byteLen < 126 ? 2 : byteLen <= 0xffff ? 4 : 10;
      const frame = Buffer.allocUnsafe(headerLen + byteLen);
      frame[0] = 0x80 | WS_OPCODES.TEXT;
      if (byteLen < 126) {
        frame[1] = byteLen;
      } else if (byteLen <= 0xffff) {
        frame[1] = 126;
        frame.writeUInt16BE(byteLen, 2);
      } else {
        frame[1] = 127;
        frame.writeBigUInt64BE(BigInt(byteLen), 2);
      }
      if (byteLen > 0) {
        frame.write(text, headerLen, byteLen, 'utf8');
      }
      this.socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Write a server-to-client frame safely.
   * @param {number} opcode
   * @param {Buffer} payload
   * @returns {boolean}
   */
  _writeFrame(opcode, payload) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    try {
      const { header, payload: body } = encodeWsFrameParts(opcode, payload, true);
      if (body.length === 0) {
        this.socket.write(header);
      } else if (body.length <= 4096) {
        const combined = Buffer.allocUnsafe(header.length + body.length);
        header.copy(combined, 0);
        body.copy(combined, header.length);
        this.socket.write(combined);
      } else {
        this.socket.cork();
        this.socket.write(header);
        this.socket.write(body);
        this.socket.uncork();
      }
      return true;
    } catch {
      return false;
    }
  }

  /** @param {Buffer} chunk */
  _handleData(chunk) {
    if (this.readyState !== WS_READY_STATES.OPEN) return;
    this._queue.push(chunk);
    // O(1) short-circuit while accumulating remaining chunks of a large frame
    if (this._pendingFrameLen > 0 && this._queue.length < this._pendingFrameLen) {
      return;
    }
    this._parseLoop();
  }

  _parseLoop() {
    while (this.readyState === WS_READY_STATES.OPEN) {
      const head2 = this._queue.peekContiguous(2);
      if (!head2) {
        this._pendingFrameLen = 0;
        return;
      }

      const b0 = head2[0];
      const b1 = head2[1];

      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      // No WebSocket extensions are negotiated; RSV1-3 must be 0.
      if (rsv !== 0) {
        this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Non-zero RSV bits');
        return;
      }

      // RFC 6455 §5.1: All client-to-server frames MUST be masked.
      if (!masked) {
        this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Client frames must be masked');
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Control frames cannot be fragmented');
          return;
        }
        if (len7 > 125) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Control frame payload exceeds 125 bytes');
          return;
        }
      }

      let headerLen = 2;
      let payloadLen = len7;

      if (len7 === 126) {
        headerLen = 4;
        const head4 = this._queue.peekContiguous(4);
        if (!head4) {
          this._pendingFrameLen = 4;
          return;
        }
        payloadLen = head4.readUInt16BE(2);
      } else if (len7 === 127) {
        headerLen = 10;
        const head10 = this._queue.peekContiguous(10);
        if (!head10) {
          this._pendingFrameLen = 10;
          return;
        }
        // RFC 6455 §5.2: Most significant bit of 64-bit length MUST be 0.
        if ((head10[2] & 0x80) !== 0) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Invalid 64-bit payload length');
          return;
        }
        const lenBig = head10.readBigUInt64BE(2);
        if (lenBig > BigInt(this.maxPayloadBytes)) {
          this.close(WS_CLOSE_CODES.MESSAGE_TOO_BIG, 'Payload exceeds maximum allowed size');
          return;
        }
        payloadLen = Number(lenBig);
      }

      // Enforce hard MAX_WS_PAYLOAD_BYTES cap before buffering full payload
      if (payloadLen > this.maxPayloadBytes) {
        this.close(WS_CLOSE_CODES.MESSAGE_TOO_BIG, 'Payload exceeds maximum allowed size');
        return;
      }
      if (!isControl && this._fragmentBytes + payloadLen > this.maxPayloadBytes) {
        this.close(WS_CLOSE_CODES.MESSAGE_TOO_BIG, 'Fragmented message exceeds maximum allowed size');
        return;
      }

      const maskOffset = headerLen;
      const frameLen = maskOffset + 4 + payloadLen;
      if (this._queue.length < frameLen) {
        // Cache required length so intermediate TCP chunks short-circuit in O(1)
        this._pendingFrameLen = frameLen;
        return;
      }
      this._pendingFrameLen = 0;

      let mask0;
      let mask1;
      let mask2;
      let mask3;
      let payload;

      const front = this._queue.chunks[0];
      if (front.length >= frameLen) {
        // Zero-copy fast path: entire frame resides in the front TCP chunk
        mask0 = front[maskOffset];
        mask1 = front[maskOffset + 1];
        mask2 = front[maskOffset + 2];
        mask3 = front[maskOffset + 3];
        payload = front.subarray(maskOffset + 4, frameLen);
        if (front.length === frameLen) {
          this._queue.chunks.shift();
        } else {
          this._queue.chunks[0] = front.subarray(frameLen);
        }
        this._queue.length -= frameLen;
      } else {
        // Multi-chunk frame: skip header, read 4 mask bytes, coalesce payload once
        const headerAndMask = this._queue.consume(maskOffset + 4);
        mask0 = headerAndMask[maskOffset];
        mask1 = headerAndMask[maskOffset + 1];
        mask2 = headerAndMask[maskOffset + 2];
        mask3 = headerAndMask[maskOffset + 3];
        payload = this._queue.consume(payloadLen);
      }

      unmaskBuffer(payload, mask0, mask1, mask2, mask3);
      this._dispatchFrame(fin, opcode, payload);
    }
  }

  /**
   * Handle one fully unmasked RFC 6455 frame.
   * @param {boolean} fin
   * @param {number} opcode
   * @param {Buffer} payload
   */
  _dispatchFrame(fin, opcode, payload) {
    switch (opcode) {
      case WS_OPCODES.PING: {
        // RFC 6455 §5.5.2: Immediately reply with Pong echoing payload
        this.pong(payload);
        this.emit('ping', payload);
        return;
      }

      case WS_OPCODES.PONG: {
        this.emit('pong', payload);
        return;
      }

      case WS_OPCODES.CLOSE: {
        if (payload.length === 1) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Invalid close frame payload length');
          return;
        }
        let code = 1005;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          if (!isValidWireCloseCode(code)) {
            this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Invalid close status code');
            return;
          }
          if (payload.length > 2) {
            const reasonSlice = payload.subarray(2);
            if (!isUtf8(reasonSlice)) {
              this.close(1007, 'Invalid UTF-8 in close reason');
              return;
            }
            reason = reasonSlice.toString('utf8');
          }
        }
        this._closeCode = code;
        this._closeReason = reason;
        const replyCode = code === 1005 ? WS_CLOSE_CODES.NORMAL : code;
        this.close(replyCode, reason);
        return;
      }

      case WS_OPCODES.TEXT:
      case WS_OPCODES.BINARY: {
        if (this._fragmentOpcode !== null) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Expected continuation frame');
          return;
        }
        if (fin) {
          this._deliverDataMessage(opcode, payload);
        } else {
          this._fragmentOpcode = opcode;
          this._fragmentChunks = [payload];
          this._fragmentBytes = payload.length;
        }
        return;
      }

      case WS_OPCODES.CONTINUATION: {
        if (this._fragmentOpcode === null) {
          this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, 'Unexpected continuation frame');
          return;
        }
        this._fragmentChunks.push(payload);
        this._fragmentBytes += payload.length;
        if (this._fragmentBytes > this.maxPayloadBytes) {
          this.close(WS_CLOSE_CODES.MESSAGE_TOO_BIG, 'Fragmented message exceeds maximum allowed size');
          return;
        }
        if (fin) {
          const origOpcode = this._fragmentOpcode;
          const combined = Buffer.concat(this._fragmentChunks, this._fragmentBytes);
          this._resetFragments();
          this._deliverDataMessage(origOpcode, combined);
        }
        return;
      }

      default: {
        this.close(WS_CLOSE_CODES.PROTOCOL_ERROR_RFC, `Unsupported opcode 0x${opcode.toString(16)}`);
      }
    }
  }

  /**
   * Deliver a complete text or binary message to listeners.
   * @param {number} opcode
   * @param {Buffer} payload
   */
  _deliverDataMessage(opcode, payload) {
    if (opcode === WS_OPCODES.TEXT) {
      if (!isUtf8(payload)) {
        this.close(1007, 'Invalid UTF-8 payload');
        return;
      }
      this.emit('message', payload.toString('utf8'), false);
    } else {
      this.emit('message', payload, true);
    }
  }

  _resetFragments() {
    this._fragmentOpcode = null;
    this._fragmentChunks = [];
    this._fragmentBytes = 0;
  }

  _clearDestroyTimer() {
    if (this._destroyTimer) {
      clearTimeout(this._destroyTimer);
      this._destroyTimer = null;
    }
  }

  _handleSocketEnd() {
    if (!this.socket.destroyed) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
    }
  }

  _handleSocketClose() {
    this._clearDestroyTimer();
    this._queue.clear();
    this._resetFragments();
    this.readyState = WS_READY_STATES.CLOSED;
    this._emitCloseOnce(this._closeCode, this._closeReason);
  }

  /** @param {Error} err */
  _handleSocketError(err) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
    this._handleSocketClose();
  }

  /**
   * @param {number} code
   * @param {string} reason
   */
  _emitCloseOnce(code, reason) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.emit('close', code, reason);
  }
}

/**
 * Write a raw HTTP error response onto an Upgrade socket and close it.
 * Never includes CORS headers.
 * @param {import('node:net').Socket} socket
 * @param {number} statusCode
 * @param {string} statusText
 * @param {string} [body]
 * @param {Record<string, string>} [extraHeaders]
 */
function rejectUpgrade(socket, statusCode, statusText, body = statusText, extraHeaders = {}) {
  const bodyBuf = Buffer.from(body, 'utf8');
  const lines = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${bodyBuf.length}`,
  ];
  for (const [k, v] of Object.entries(extraHeaders)) {
    lines.push(`${k}: ${v}`);
  }
  lines.push('', '');
  try {
    if (!socket.destroyed && socket.writable) {
      socket.end(Buffer.concat([Buffer.from(lines.join('\r\n'), 'latin1'), bodyBuf]));
    } else if (!socket.destroyed) {
      socket.destroy();
    }
  } catch {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
}

/**
 * Pure-Node HTTP + RFC 6455 WebSocket server.
 *
 * Events:
 * - 'connection' (ws: WsConnection, req: http.IncomingMessage)
 * - 'listening'  ({ host: string, port: number })
 * - 'error'      (err: Error)
 * - 'close'      ()
 */
export class WsServer extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {string} [options.host]
   * @param {number} [options.port]
   * @param {string} [options.wsPath]
   * @param {string} [options.healthPath]
   * @param {number} [options.maxPayloadBytes]
   * @param {() => Record<string, unknown>} [options.getHealth]
   * @param {(origin: unknown) => boolean} [options.validateOrigin]
   */
  constructor(options = {}) {
    super();
    this._host = typeof options.host === 'string' && options.host.trim()
      ? options.host.trim()
      : DEFAULT_HOST;
    this._configuredPort =
      typeof options.port === 'number' && Number.isInteger(options.port) && options.port >= 0
        ? options.port
        : DEFAULT_PORT;
    this._wsPath = typeof options.wsPath === 'string' ? options.wsPath : WS_PATH;
    this._healthPath = typeof options.healthPath === 'string' ? options.healthPath : HEALTH_PATH;
    this._maxPayloadBytes =
      typeof options.maxPayloadBytes === 'number' && options.maxPayloadBytes > 0
        ? options.maxPayloadBytes
        : MAX_WS_PAYLOAD_BYTES;
    this._getHealth =
      typeof options.getHealth === 'function' ? options.getHealth : () => ({ ok: true });
    this._validateOrigin =
      typeof options.validateOrigin === 'function'
        ? options.validateOrigin
        : isValidChromeExtensionOrigin;

    /** @type {Set<WsConnection>} */
    this.clients = new Set();
    this._listening = false;

    this.httpServer = http.createServer(this._handleHttpRequest.bind(this));
    // Disable Nagle's algorithm on all loopback sockets (HTTP /health & WS /ws)
    // to eliminate 40-200ms delayed-ACK stalls on macOS loopback.
    this.httpServer.on('connection', (socket) => {
      socket.setNoDelay?.(true);
    });
    this.httpServer.on('upgrade', this._handleUpgrade.bind(this));
    this.httpServer.on('error', (err) => {
      if (this._listening && this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    });
  }

  get host() {
    return this._host;
  }

  get port() {
    const addr = this.httpServer.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this._configuredPort;
  }

  address() {
    return this.httpServer.address();
  }

  /**
   * Bind and start listening on `host:port`.
   * @returns {Promise<{ host: string, port: number }>}
   */
  listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        this._listening = true;
        const info = { host: this._host, port: this.port };
        this.emit('listening', info);
        resolve(info);
      };

      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this._configuredPort, this._host);
    });
  }

  /**
   * Alias for `listen()`.
   */
  start() {
    return this.listen();
  }

  /**
   * Close all active WebSocket connections and shut down the HTTP server.
   * @param {number} [closeCode]
   * @param {string} [reason]
   * @returns {Promise<void>}
   */
  close(closeCode = WS_CLOSE_CODES.SERVER_SHUTDOWN, reason = 'Server shutting down') {
    for (const client of Array.from(this.clients)) {
      try {
        client.close(closeCode, reason);
      } catch {
        client.terminate();
      }
    }
    this.clients.clear();

    return new Promise((resolve) => {
      if (!this._listening && !this.httpServer.listening) {
        resolve();
        return;
      }
      this._listening = false;
      this.httpServer.close(() => {
        this.emit('close');
        resolve();
      });
      // Ensure keep-alive HTTP sockets don't stall shutdown
      this.httpServer.closeIdleConnections?.();
    });
  }

  /**
   * Handle plain HTTP requests (`GET /health` only; strictly no CORS headers, never leaks token).
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  _handleHttpRequest(req, res) {
    if (req.url === this._healthPath) {
      if (req.method !== 'GET') {
        const body = JSON.stringify({ ok: false, error: 'Method Not Allowed' });
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          Allow: 'GET',
        });
        res.end(body);
        return;
      }

      let rawHealth;
      try {
        rawHealth = this._getHealth() ?? { ok: true };
      } catch {
        rawHealth = { ok: false };
      }

      // Defense-in-depth: never allow an auth token field to leak in /health
      const safeHealth =
        rawHealth && typeof rawHealth === 'object' && !Array.isArray(rawHealth)
          ? { ...rawHealth }
          : { ok: true };
      delete safeHealth.token;
      delete safeHealth.authToken;

      const body = JSON.stringify(safeHealth);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return;
    }

    const body = JSON.stringify({ ok: false, error: 'Not Found' });
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  /**
   * Handle HTTP -> WebSocket Upgrade strictly enforcing path and Chrome extension Origin.
   * @param {http.IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   */
  _handleUpgrade(req, socket, head) {
    // 1. Strict path check (exact match, no query parameters)
    if (req.url !== this._wsPath) {
      rejectUpgrade(socket, 404, 'Not Found', 'Not Found');
      return;
    }

    // 2. Strict Chrome extension Origin validation (blocks all web pages & missing/forged origins)
    const origin = req.headers.origin;
    if (!this._validateOrigin(origin)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'Forbidden');
      return;
    }

    // 3. RFC 6455 Upgrade header checks
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      rejectUpgrade(socket, 400, 'Bad Request', 'Missing Upgrade: websocket');
      return;
    }

    const wsVersion = req.headers['sec-websocket-version'];
    if (wsVersion !== undefined && String(wsVersion).trim() !== '13') {
      rejectUpgrade(socket, 426, 'Upgrade Required', 'Supported version: 13', {
        'Sec-WebSocket-Version': '13',
      });
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || !wsKey.trim()) {
      rejectUpgrade(socket, 400, 'Bad Request', 'Missing Sec-WebSocket-Key');
      return;
    }

    const accept = computeWebSocketAccept(wsKey);
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.write(responseHeaders, 'latin1');

    const conn = new WsConnection(socket, {
      origin: typeof origin === 'string' ? origin : '',
      maxPayloadBytes: this._maxPayloadBytes,
    });

    this.clients.add(conn);
    conn.once('close', () => {
      this.clients.delete(conn);
    });

    // Emit 'connection' BEFORE ingesting `head` so listeners can attach 'message' handlers first
    this.emit('connection', conn, req);
    if (head && head.length > 0) {
      conn.ingestHead(head);
    }
  }
}

/**
 * Convenience factory for creating a WsServer instance.
 * @param {ConstructorParameters<typeof WsServer>[0]} [options]
 */
export function createWsServer(options = {}) {
  return new WsServer(options);
}
