/**
 * Antigravity Chrome — O(n) Buffer-Based NDJSON Line Parser
 *
 * Avoids O(n^2) string concatenation/flattening and repeated indexOf() scans
 * when multi-megabyte JSON lines (e.g. Retina screenshots) arrive across
 * hundreds of 8 KB Unix-socket or stdio chunks on macOS.
 *
 * - Fast path: single-chunk lines are sliced & decoded directly via buf.toString('utf8', start, end)
 *   with zero intermediate Buffer allocations.
 * - Multi-chunk path: scans ONLY each newly arrived chunk for 0x0a ('\n' never appears inside
 *   UTF-8 multibyte sequences), queues Buffers in O(1), enforces maxLineBytes in O(1),
 *   and performs a single Buffer.concat() when the terminating newline arrives.
 */

export class NdjsonLineParser {
  /**
   * @param {object} options
   * @param {(line: string) => void} options.onLine
   * @param {number} [options.maxLineBytes]
   * @param {() => void} [options.onOverflow]
   */
  constructor(options) {
    if (!options || typeof options.onLine !== 'function') {
      throw new TypeError('NdjsonLineParser requires an onLine callback');
    }
    this.onLine = options.onLine;
    this.maxLineBytes =
      typeof options.maxLineBytes === 'number' && options.maxLineBytes > 0
        ? options.maxLineBytes
        : Infinity;
    this.onOverflow = typeof options.onOverflow === 'function' ? options.onOverflow : null;

    /** @type {Buffer[]} */
    this._chunks = [];
    this._bufferedBytes = 0;
  }

  /**
   * Feed a Buffer or UTF-8 string chunk from a socket/stream.
   * Returns `false` if `maxLineBytes` was exceeded.
   * @param {Buffer | string} chunk
   * @returns {boolean}
   */
  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (buf.length === 0) return true;

    let start = 0;
    const len = buf.length;

    while (start < len) {
      const nlIdx = buf.indexOf(0x0a, start);
      if (nlIdx === -1) {
        const tail = start === 0 ? buf : buf.subarray(start);
        if (this._bufferedBytes + tail.length > this.maxLineBytes) {
          this.reset();
          if (this.onOverflow) this.onOverflow();
          return false;
        }
        this._chunks.push(tail);
        this._bufferedBytes += tail.length;
        return true;
      }

      if (this._chunks.length === 0) {
        // Zero-copy fast path: entire line lives in `buf[start..nlIdx)`
        const end = nlIdx > start && buf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
        if (end - start > this.maxLineBytes) {
          this.reset();
          if (this.onOverflow) this.onOverflow();
          return false;
        }
        if (end > start) {
          const line = buf.toString('utf8', start, end).trim();
          if (line.length > 0) {
            this.onLine(line);
          }
        }
      } else {
        // Multi-chunk path: join queued pieces once
        const pieceLen = nlIdx - start;
        const totalBytes = this._bufferedBytes + pieceLen;
        if (totalBytes > this.maxLineBytes) {
          this.reset();
          if (this.onOverflow) this.onOverflow();
          return false;
        }
        if (pieceLen > 0) {
          this._chunks.push(buf.subarray(start, nlIdx));
        }
        const full = Buffer.concat(this._chunks, totalBytes);
        this._chunks = [];
        this._bufferedBytes = 0;

        const end = full.length > 0 && full[full.length - 1] === 0x0d ? full.length - 1 : full.length;
        if (end > 0) {
          const line = full.toString('utf8', 0, end).trim();
          if (line.length > 0) {
            this.onLine(line);
          }
        }
      }

      start = nlIdx + 1;
    }

    return true;
  }

  /**
   * Flush any remaining unterminated bytes at EOF.
   */
  flush() {
    if (this._chunks.length === 0) return;
    const full =
      this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks, this._bufferedBytes);
    this._chunks = [];
    this._bufferedBytes = 0;

    const line = full.toString('utf8').trim();
    if (line.length > 0) {
      this.onLine(line);
    }
  }

  reset() {
    this._chunks = [];
    this._bufferedBytes = 0;
  }
}
