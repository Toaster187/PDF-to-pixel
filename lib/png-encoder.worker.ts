/// <reference lib="webworker" />
import {
  createPngEncoderCore,
  type EncoderInbound,
} from '@/lib/png-encoder-core';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const core = createPngEncoderCore((message, transfer) =>
  scope.postMessage(message, transfer ?? []),
);

// Messages must be processed strictly in order (rows depend on each other).
let queue = Promise.resolve();
scope.onmessage = (event: MessageEvent<EncoderInbound>) => {
  const message = event.data;
  queue = queue.then(() => core.handle(message));
};
