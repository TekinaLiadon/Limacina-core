import { deflateSync } from "node:zlib";
import { crc32, MAX_PNG_DIMENSION } from "../png";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const TEST_PNG_SIGNATURE = PNG_SIGNATURE;
const IHDR_CHUNK_BYTES = 25;
const IDAT_CHUNK_OVERHEAD = 12;
const IEND_CHUNK_BYTES = 12;
const STORED_BLOCK_MAX = 65535;
const ZLIB_STORED_FIXED_OVERHEAD = 6;
const ZLIB_STORED_BLOCK_OVERHEAD = 5;

function adler32(data: Buffer): number {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function storedZlibStream(data: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0x78, 0x01])];
  for (let offset = 0; ; offset += STORED_BLOCK_MAX) {
    const chunk = data.subarray(offset, offset + STORED_BLOCK_MAX);
    const header = Buffer.alloc(5);
    header[0] = chunk.length < STORED_BLOCK_MAX ? 1 : 0;
    header.writeUInt16LE(chunk.length, 1);
    header.writeUInt16LE(~chunk.length & 0xffff, 3);
    parts.push(header, chunk);
    if (header[0] === 1) break;
  }
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(adler32(data), 0);
  parts.push(adler);
  return Buffer.concat(parts);
}

function rawBytesForIdatTarget(idatTarget: number, fill: number): Buffer {
  let rawLength = idatTarget - ZLIB_STORED_FIXED_OVERHEAD - ZLIB_STORED_BLOCK_OVERHEAD;
  for (let i = 0; i < 8; i++) {
    const blocks = Math.max(1, Math.ceil(rawLength / STORED_BLOCK_MAX));
    const next = idatTarget - ZLIB_STORED_FIXED_OVERHEAD - ZLIB_STORED_BLOCK_OVERHEAD * blocks;
    if (next === rawLength) break;
    if (next < 0) {
      throw new Error(`totalBytes меньше минимальной структуры PNG`);
    }
    rawLength = next;
  }
  return Buffer.alloc(rawLength, fill);
}

export interface TestPngOptions {
  width?: number;
  height?: number;
  variant?: number;
  totalBytes?: number;
}

export interface OversizeResavePng {
  original: Buffer;
  resaved: Buffer;
}

const OVERSIZE_SEARCH_STEP = 250;
const OVERSIZE_SEARCH_LIMIT_DELTA = 3000;
const OVERSIZE_MARGIN_BYTES = 200;
const RGBA_ROW_BYTES = 1 + MAX_PNG_DIMENSION * 4;

function cumulativeBytes(seed: number, size: number): Buffer {
  let randomState = seed >>> 0;
  const nextRandom = (): number => {
    randomState = (randomState + 0x6d2b79f5) | 0;
    let mixed = Math.imul(randomState ^ (randomState >>> 15), 1 | randomState);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const buf = Buffer.alloc(size);
  let prev = 0;
  for (let i = 0; i < size; i++) {
    prev = (prev + Math.floor(nextRandom() * 64)) & 0xff;
    buf[i] = prev;
  }
  return buf;
}

function oversizeCandidate(rawLength: number, limitBytes: number): OversizeResavePng | undefined {
  const rawImageData = cumulativeBytes(1, rawLength);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(MAX_PNG_DIMENSION, 0);
  ihdr.writeUInt32BE(Math.ceil(rawLength / RGBA_ROW_BYTES), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const tightStream = deflateSync(rawImageData, { level: 9 });
  const resaveStream = deflateSync(rawImageData);
  const firstChunkEnd = Math.floor(tightStream.length / 2);
  const original = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", tightStream.subarray(0, firstChunkEnd)),
    pngChunk("IDAT", tightStream.subarray(firstChunkEnd)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  const resaved = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", resaveStream),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);

  const headroom = limitBytes - original.length;
  const overshoot = resaved.length - limitBytes;
  if (headroom < OVERSIZE_MARGIN_BYTES || overshoot <= OVERSIZE_MARGIN_BYTES) return undefined;
  return { original, resaved };
}

export function buildPngOversizeAfterResave(limitBytes: number): OversizeResavePng {
  for (
    let rawLength = limitBytes;
    rawLength <= limitBytes + OVERSIZE_SEARCH_LIMIT_DELTA;
    rawLength += OVERSIZE_SEARCH_STEP
  ) {
    const candidate = oversizeCandidate(rawLength, limitBytes);
    if (candidate) return candidate;
  }
  throw new Error(`Не удалось построить PNG, пересборка которого превышает лимит ${limitBytes}`);
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk, 4, 8 + data.length), 8 + data.length);
  return chunk;
}

export function buildTestPng(options: TestPngOptions = {}): Buffer {
  const width = options.width ?? 64;
  const height = options.height ?? 64;
  const variant = options.variant ?? 0;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  if (options.totalBytes !== undefined) {
    const idatTarget =
      options.totalBytes -
      PNG_SIGNATURE.length -
      IHDR_CHUNK_BYTES -
      IDAT_CHUNK_OVERHEAD -
      IEND_CHUNK_BYTES;
    if (idatTarget < 0) {
      throw new Error(`totalBytes ${options.totalBytes} меньше минимальной структуры PNG`);
    }
    const rawImageData = rawBytesForIdatTarget(idatTarget, variant & 0xff);
    const rowBytes = 1 + MAX_PNG_DIMENSION * 4;
    ihdr.writeUInt32BE(MAX_PNG_DIMENSION, 0);
    ihdr.writeUInt32BE(Math.ceil(rawImageData.length / rowBytes), 4);
    return Buffer.concat([
      PNG_SIGNATURE,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", storedZlibStream(rawImageData)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
  }

  const row = Buffer.alloc(1 + width * 4);
  row[8] = variant & 0xff;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
