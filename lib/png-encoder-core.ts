import { Zlib } from 'fflate';

/**
 * Shared PNG encoder core. Runs inside a dedicated Web Worker (preferred) so
 * that row filtering, deflate compression and CRC calculation happen in
 * parallel with PDF rendering on the main thread. The same code is used as an
 * in-thread fallback when workers are unavailable.
 */

export type EncoderStartMessage = {
  type: 'start';
  width: number;
  nativeCompression: boolean;
};

export type EncoderTileMessage = {
  type: 'tile';
  id: number;
  rgba: ArrayBuffer;
  x: number;
  tileWidth: number;
  rows: number;
  stripStart: boolean;
  stripEnd: boolean;
};

export type EncoderFinishMessage = { type: 'finish' };
export type EncoderAbortMessage = { type: 'abort' };

export type EncoderInbound =
  | EncoderStartMessage
  | EncoderTileMessage
  | EncoderFinishMessage
  | EncoderAbortMessage;

export type EncoderOutbound =
  | { type: 'data'; bytes: ArrayBuffer }
  | { type: 'ack'; id: number }
  | { type: 'finished' }
  | { type: 'error'; message: string };

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

export function crc32Update(crc: number, bytes: Uint8Array): number {
  let value = crc;
  const length = bytes.length;
  for (let index = 0; index < length; index += 1) {
    value = CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return value;
}

const IDAT_TYPE = new Uint8Array([73, 68, 65, 84]);
// Large IDAT chunks mean fewer messages, fewer IPC calls (Tauri) and fewer
// file-system writes. 4 MiB keeps memory bounded while cutting overhead.
const IDAT_TARGET_BYTES = 4 * 1024 * 1024;

type Emit = (bytes: Uint8Array) => void;

type Deflater = {
  write: (chunk: Uint8Array) => Promise<void>;
  finish: () => Promise<void>;
  abort: () => Promise<void>;
};

function createIdatBatcher(emit: Emit) {
  let parts: Uint8Array[] = [];
  let size = 0;

  const flush = () => {
    if (!size) return;
    const chunk = new Uint8Array(size + 12);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, size);
    chunk.set(IDAT_TYPE, 4);
    let offset = 8;
    for (const part of parts) {
      chunk.set(part, offset);
      offset += part.length;
    }
    const crc = crc32Update(0xffffffff, chunk.subarray(4, size + 8));
    view.setUint32(size + 8, (crc ^ 0xffffffff) >>> 0);
    parts = [];
    size = 0;
    emit(chunk);
  };

  return {
    push(bytes: Uint8Array) {
      if (!bytes.length) return;
      parts.push(bytes);
      size += bytes.length;
      if (size >= IDAT_TARGET_BYTES) flush();
    },
    flush,
  };
}

function createNativeDeflater(push: (bytes: Uint8Array) => void): Deflater {
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const pump = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value?.byteLength) push(value);
    }
  })();
  return {
    write: (chunk) => writer.write(chunk as Uint8Array<ArrayBuffer>),
    finish: async () => {
      await writer.close();
      await pump;
    },
    abort: async () => {
      await writer.abort().catch(() => undefined);
      await pump.catch(() => undefined);
    },
  };
}

function createJavascriptDeflater(push: (bytes: Uint8Array) => void): Deflater {
  const compressor = new Zlib({ level: 1, mem: 8 }, (chunk) => {
    if (chunk.length) push(chunk);
  });
  return {
    write: async (chunk) => compressor.push(chunk, false),
    finish: async () => compressor.push(new Uint8Array(0), true),
    abort: async () => undefined,
  };
}

export type PngEncoderCore = {
  handle: (message: EncoderInbound) => Promise<void>;
};

/** Creates an encoder that reports results through `post`. */
export function createPngEncoderCore(
  post: (message: EncoderOutbound, transfer?: Transferable[]) => void,
): PngEncoderCore {
  let width = 0;
  let filteredRowBytes = 0;
  let filtered: Uint8Array | null = null;
  let leftPixels: Uint8Array | null = null;
  let deflater: Deflater | null = null;
  let batcher: ReturnType<typeof createIdatBatcher> | null = null;

  const filterTile = (message: EncoderTileMessage) => {
    const { rows, tileWidth, x } = message;
    if (message.stripStart || !filtered || !leftPixels) {
      filtered = new Uint8Array(filteredRowBytes * rows);
      leftPixels = new Uint8Array(rows * 3);
      for (let row = 0; row < rows; row += 1) {
        filtered[row * filteredRowBytes] = 1; // PNG "Sub" filter
      }
    }
    const rgba = new Uint8Array(message.rgba);
    const target = filtered;
    const left = leftPixels;

    for (let row = 0; row < rows; row += 1) {
      let source = row * tileWidth * 4;
      let output = row * filteredRowBytes + 1 + x * 3;
      const leftOffset = row * 3;
      let leftRed = left[leftOffset];
      let leftGreen = left[leftOffset + 1];
      let leftBlue = left[leftOffset + 2];
      const end = source + tileWidth * 4;
      while (source < end) {
        const red = rgba[source];
        const green = rgba[source + 1];
        const blue = rgba[source + 2];
        target[output] = (red - leftRed) & 0xff;
        target[output + 1] = (green - leftGreen) & 0xff;
        target[output + 2] = (blue - leftBlue) & 0xff;
        leftRed = red;
        leftGreen = green;
        leftBlue = blue;
        source += 4;
        output += 3;
      }
      left[leftOffset] = leftRed;
      left[leftOffset + 1] = leftGreen;
      left[leftOffset + 2] = leftBlue;
    }
  };

  const handle = async (message: EncoderInbound) => {
    try {
      switch (message.type) {
        case 'start': {
          width = message.width;
          filteredRowBytes = width * 3 + 1;
          batcher = createIdatBatcher((bytes) =>
            post({ type: 'data', bytes: bytes.buffer as ArrayBuffer }, [
              bytes.buffer as ArrayBuffer,
            ]),
          );
          const push = (bytes: Uint8Array) => batcher?.push(bytes);
          deflater = null;
          if (message.nativeCompression && typeof CompressionStream !== 'undefined') {
            try {
              deflater = createNativeDeflater(push);
            } catch {
              deflater = null;
            }
          }
          deflater ??= createJavascriptDeflater(push);
          return;
        }
        case 'tile': {
          if (!deflater) throw new Error('PNG-Encoder wurde nicht gestartet.');
          filterTile(message);
          if (message.stripEnd && filtered) {
            const strip = filtered;
            filtered = null;
            leftPixels = null;
            await deflater.write(strip);
          }
          post({ type: 'ack', id: message.id });
          return;
        }
        case 'finish': {
          if (!deflater || !batcher) throw new Error('PNG-Encoder wurde nicht gestartet.');
          await deflater.finish();
          batcher.flush();
          deflater = null;
          post({ type: 'finished' });
          return;
        }
        case 'abort': {
          await deflater?.abort();
          deflater = null;
          filtered = null;
          leftPixels = null;
          return;
        }
      }
    } catch (error) {
      post({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return { handle };
}
