import { constants, crc32, deflateRawSync } from "node:zlib";

// One gzip member, written in pieces that are each compressed and flushed to a
// byte boundary before they're sent. Node's streaming gzip holds back an
// unknown amount of output until it ends, so a size limit could only be kept by
// dropping output, which leaves a truncated stream that Chamber rejects as an
// aborted transport. Here the Action knows the exact size of every piece before
// it sends it, and can close the stream validly after any of them: the final
// empty block and the trailer are always CLOSING_BYTES long.
const HEADER = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0xff]);
// A final fixed-Huffman block holding only its end-of-block code.
const FINAL_BLOCK = Buffer.from([0x03, 0x00]);

export const GZIP_HEADER_BYTES = HEADER.length;
export const GZIP_CLOSING_BYTES = FINAL_BLOCK.length + 8;

export class GzipPieces {
  #crc = 0;
  #size = 0;

  header(): Buffer {
    return Buffer.from(HEADER);
  }

  // Compresses input without committing it: a piece the caller doesn't send
  // must not count towards the trailer.
  compress(input: Buffer): Buffer {
    // A sync flush ends the piece on a byte boundary without a final block,
    // so pieces concatenate into one valid deflate stream.
    return deflateRawSync(input, { finishFlush: constants.Z_SYNC_FLUSH });
  }

  commit(input: Buffer): void {
    this.#crc = crc32(input, this.#crc);
    this.#size = (this.#size + input.length) % 2 ** 32;
  }

  closing(): Buffer {
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(this.#crc >>> 0, 0);
    trailer.writeUInt32LE(this.#size >>> 0, 4);
    return Buffer.concat([FINAL_BLOCK, trailer]);
  }
}
