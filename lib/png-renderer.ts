import type { PDFPageProxy } from 'pdfjs-dist';

import { getDevicePerformanceProfile } from '@/lib/device-performance';
import {
  crc32Update,
  createPngEncoderCore,
  type EncoderInbound,
  type EncoderOutbound,
} from '@/lib/png-encoder-core';

export type RenderProgress = {
  ratio: number;
  message: string;
};

type RenderOptions = {
  width: number;
  height: number;
  scale: number;
  dpi: number;
  signal?: AbortSignal;
  onProgress?: (progress: RenderProgress) => void;
};

type ChunkWriter = (chunk: Uint8Array) => Promise<void> | void;

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
// How many rendered tiles may wait for the encoder while the next one renders.
const MAX_TILES_IN_FLIGHT = 1;

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  const crc = crc32Update(0xffffffff, chunk.subarray(4, data.length + 8));
  view.setUint32(data.length + 8, (crc ^ 0xffffffff) >>> 0);
  return chunk;
}

function makeHeader(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = 2;
  return pngChunk('IHDR', data);
}

function makePhysicalResolution(dpi: number): Uint8Array {
  const pixelsPerMeter = Math.max(1, Math.round(dpi / 0.0254));
  const data = new Uint8Array(9);
  const view = new DataView(data.buffer);
  view.setUint32(0, pixelsPerMeter);
  view.setUint32(4, pixelsPerMeter);
  data[8] = 1;
  return pngChunk('pHYs', data);
}

function abortError() {
  return new DOMException('Export abgebrochen', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

/* ------------------------------------------------------------------ */
/* Encoder transport: dedicated worker, or in-thread fallback          */
/* ------------------------------------------------------------------ */

type Transport = {
  send: (message: EncoderInbound, transfer?: Transferable[]) => void;
  setListener: (listener: (message: EncoderOutbound) => void) => void;
  dispose: () => void;
  reusable: boolean;
};

let sharedWorker: Worker | null = null;
let workerUnavailable = false;

function createWorkerTransport(): Transport | null {
  if (workerUnavailable || typeof Worker === 'undefined') return null;
  try {
    sharedWorker ??= new Worker(
      new URL('./png-encoder.worker.ts', import.meta.url),
      { type: 'module', name: 'pdf-pixel-png-encoder' },
    );
  } catch {
    workerUnavailable = true;
    return null;
  }
  const worker = sharedWorker;
  let listener: ((message: EncoderOutbound) => void) | null = null;
  worker.onmessage = (event: MessageEvent<EncoderOutbound>) =>
    listener?.(event.data);
  worker.onerror = (event) => {
    event.preventDefault();
    listener?.({
      type: 'error',
      message: event.message || 'PNG-Worker ist abgestürzt.',
    });
  };
  return {
    send: (message, transfer) => worker.postMessage(message, transfer ?? []),
    setListener: (next) => {
      listener = next;
    },
    dispose: () => {
      worker.onmessage = null;
      worker.onerror = null;
    },
    reusable: true,
  };
}

function createInlineTransport(): Transport {
  let listener: ((message: EncoderOutbound) => void) | null = null;
  const core = createPngEncoderCore((message) => listener?.(message));
  let queue = Promise.resolve();
  return {
    send: (message) => {
      queue = queue.then(() => core.handle(message));
    },
    setListener: (next) => {
      listener = next;
    },
    dispose: () => undefined,
    reusable: false,
  };
}

function terminateSharedWorker() {
  sharedWorker?.terminate();
  sharedWorker = null;
}

type EncoderClient = {
  sendTile: (
    tile: Omit<Extract<EncoderInbound, { type: 'tile' }>, 'type' | 'id'>,
  ) => Promise<void>;
  waitForCapacity: (limit: number) => Promise<void>;
  finish: () => Promise<void>;
  abort: () => void;
};

function createEncoderClient(
  width: number,
  nativeCompression: boolean,
  writeChunk: ChunkWriter,
): EncoderClient {
  const transport = createWorkerTransport() ?? createInlineTransport();
  const pendingAcks = new Map<number, () => void>();
  let nextId = 0;
  let failure: Error | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let finished: (() => void) | null = null;
  let capacityWaiter: (() => void) | null = null;
  let rejectAll: ((error: Error) => void)[] = [];

  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    for (const reject of rejectAll) reject(error);
    rejectAll = [];
  };

  transport.setListener((message) => {
    switch (message.type) {
      case 'data': {
        const bytes = new Uint8Array(message.bytes);
        writeChain = writeChain
          .then(() => (failure ? undefined : writeChunk(bytes)))
          .catch((error: unknown) =>
            fail(error instanceof Error ? error : new Error(String(error))),
          );
        return;
      }
      case 'ack': {
        const resolve = pendingAcks.get(message.id);
        pendingAcks.delete(message.id);
        resolve?.();
        capacityWaiter?.();
        return;
      }
      case 'finished':
        finished?.();
        return;
      case 'error':
        fail(new Error(message.message));
    }
  });

  transport.send({ type: 'start', width, nativeCompression });

  const guard = <T>(executor: (resolve: (value: T) => void) => void) =>
    new Promise<T>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      rejectAll.push(reject);
      executor(resolve);
    });

  return {
    sendTile: (tile) => {
      if (failure) return Promise.reject(failure);
      const id = nextId;
      nextId += 1;
      const ack = guard<void>((resolve) => pendingAcks.set(id, resolve));
      ack.catch(() => undefined);
      transport.send({ type: 'tile', id, ...tile }, [tile.rgba]);
      return ack;
    },
    waitForCapacity: async (limit) => {
      while (pendingAcks.size >= limit) {
        await guard<void>((resolve) => {
          capacityWaiter = () => {
            capacityWaiter = null;
            resolve();
          };
        });
      }
      // Surface write errors early instead of rendering more strips.
      if (failure) throw failure;
    },
    finish: async () => {
      await guard<void>((resolve) => {
        finished = resolve;
        transport.send({ type: 'finish' });
      });
      await writeChain;
      if (failure) throw failure;
      transport.dispose();
    },
    abort: () => {
      fail(abortError() as unknown as Error);
      transport.dispose();
      if (transport.reusable) terminateSharedWorker();
      else transport.send({ type: 'abort' });
    },
  };
}

function createProgressReporter(
  onProgress?: (progress: RenderProgress) => void,
) {
  let lastUpdate = 0;
  return (progress: RenderProgress, force = false) => {
    const now = performance.now();
    if (!force && now - lastUpdate < 80) return;
    lastUpdate = now;
    onProgress?.(progress);
  };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export async function streamPageToPng(
  page: PDFPageProxy,
  options: RenderOptions,
  writeChunk: ChunkWriter,
): Promise<void> {
  const { width, height, scale, dpi, signal, onProgress } = options;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error('Ungültige PNG-Abmessungen.');
  }
  if (width > 2_147_483_647 || height > 2_147_483_647) {
    throw new Error('Die Seite überschreitet die maximale PNG-Abmessung.');
  }

  const rowBytes = width * 3;
  if (!Number.isSafeInteger(rowBytes) || rowBytes + 1 > 2_147_483_647) {
    throw new Error('Eine einzelne PNG-Zeile ist für diesen Browser zu groß.');
  }

  throwIfAborted(signal);
  await writeChunk(PNG_SIGNATURE);
  await writeChunk(makeHeader(width, height));
  await writeChunk(makePhysicalResolution(dpi));

  const profile = getDevicePerformanceProfile();
  const viewport = page.getViewport({ scale });
  const report = createProgressReporter(onProgress);
  const filteredRowBytes = rowBytes + 1;
  const overlap = 4;
  const maximumCoreSide = Math.max(1, profile.maxCanvasSide - overlap * 2);
  const tileWidthLimit = Math.min(width, maximumCoreSide);
  const widestCanvas = Math.min(
    profile.maxCanvasSide,
    tileWidthLimit + overlap * 2,
  );
  // Tall strips mean fewer full-page render passes, which dominate runtime.
  const heightForStripMemory = Math.max(
    1,
    Math.floor(profile.stripBudgetBytes / filteredRowBytes),
  );
  const heightForCanvasMemory = Math.max(
    1,
    Math.floor(profile.maxCanvasBytes / (widestCanvas * 4)) - overlap * 2,
  );
  const coreStripHeight = Math.max(
    1,
    Math.min(maximumCoreSide, heightForStripMemory, heightForCanvasMemory),
  );
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', {
    alpha: false,
    willReadFrequently: !profile.useHardwareCanvas,
  });
  if (!context)
    throw new Error('Die Browser-Zeichenfläche konnte nicht geöffnet werden.');

  const encoder = createEncoderClient(
    width,
    profile.nativeCompression,
    writeChunk,
  );
  const onAbort = () => encoder.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (let y = 0; y < height; y += coreStripHeight) {
      throwIfAborted(signal);
      const stripHeight = Math.min(coreStripHeight, height - y);

      for (let x = 0; x < width; x += tileWidthLimit) {
        throwIfAborted(signal);
        const tileWidth = Math.min(tileWidthLimit, width - x);
        const renderX = Math.max(0, x - overlap);
        const renderY = Math.max(0, y - overlap);
        const renderRight = Math.min(width, x + tileWidth + overlap);
        const renderBottom = Math.min(height, y + stripHeight + overlap);
        const renderWidth = renderRight - renderX;
        const renderHeight = renderBottom - renderY;
        if (canvas.width !== renderWidth) canvas.width = renderWidth;
        if (canvas.height !== renderHeight) canvas.height = renderHeight;

        const renderTask = page.render({
          canvas,
          viewport,
          transform: [1, 0, 0, 1, -renderX, -renderY],
          background: '#ffffff',
          intent: 'print',
        });
        const cancelRender = () => renderTask.cancel();
        signal?.addEventListener('abort', cancelRender, { once: true });
        try {
          await renderTask.promise;
        } catch (error) {
          if (signal?.aborted) throw abortError();
          throw error;
        } finally {
          signal?.removeEventListener('abort', cancelRender);
        }

        const sourceX = x - renderX;
        const sourceY = y - renderY;
        const rgba = context.getImageData(
          sourceX,
          sourceY,
          tileWidth,
          stripHeight,
        ).data;

        // Do not let rendered tiles pile up faster than the encoder drains them.
        await encoder.waitForCapacity(MAX_TILES_IN_FLIGHT);
        throwIfAborted(signal);
        void encoder
          .sendTile({
            rgba: rgba.buffer as ArrayBuffer,
            x,
            tileWidth,
            rows: stripHeight,
            stripStart: x === 0,
            stripEnd: x + tileWidth >= width,
          })
          .catch(() => undefined);

        const tileProgress =
          (y + ((x + tileWidth) / width) * stripHeight) / height;
        report({
          ratio: tileProgress * 0.97,
          message: `Rendern & Komprimieren parallel · ${Math.round(tileProgress * 100)} %`,
        });
      }
    }

    throwIfAborted(signal);
    report({ ratio: 0.98, message: 'PNG wird abgeschlossen …' }, true);
    await encoder.finish();
    throwIfAborted(signal);
    await writeChunk(pngChunk('IEND', new Uint8Array(0)));
    report({ ratio: 1, message: 'PNG ist fertig' }, true);
  } catch (error) {
    encoder.abort();
    throw signal?.aborted ? abortError() : error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    canvas.width = 1;
    canvas.height = 1;
  }
}

export async function renderPageToPng(
  page: PDFPageProxy,
  options: RenderOptions,
): Promise<Blob> {
  const parts: BlobPart[] = [];
  await streamPageToPng(page, options, (chunk) => {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    parts.push(copy.buffer);
  });
  return new Blob(parts, { type: 'image/png' });
}
