export type TransferProgress = {
  loaded: number;
  total: number;
  transferred: number;
  networkComplete: boolean;
};

export type TransferProgressListener = (progress: TransferProgress | null) => void;
type RequestProgress = (progress: { loaded: number }) => void;

export function createChunkMeter(sizes: readonly number[], onProgress?: TransferProgressListener, signal?: AbortSignal) {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  let remaining = sizes.length;
  let loaded = 0;
  let transferred = 0;
  let stopped = false;
  const active = () => !stopped && !signal?.aborted;
  const report = () => {
    if (active()) onProgress?.({ loaded, total, transferred, networkComplete: remaining === 0 });
  };
  report();

  return {
    stop() {
      if (!active()) return;
      stopped = true;
      onProgress?.(null);
    },
    chunk(index: number) {
      const size = sizes[index];
      let observed = 0;

      function record(bytes: number) {
        if (!Number.isFinite(bytes) || bytes <= observed) return false;
        loaded += Math.min(bytes, size) - Math.min(observed, size);
        transferred += bytes - observed;
        observed = bytes;
        return true;
      }

      return {
        async request<T>(send: (progress: RequestProgress) => Promise<T>): Promise<T> {
          let pending = true;
          try {
            return await send(({ loaded }) => {
              if (pending && active() && record(loaded)) report();
            });
          } finally {
            pending = false;
          }
        },
        reset() {
          if (!active()) return;
          loaded -= Math.min(observed, size);
          observed = 0;
          report();
        },
        complete() {
          if (!active()) return;
          // Success fills in bytes the request did not report.
          record(size);
          remaining--;
          report();
        }
      };
    }
  };
}

const sampleInterval = 250;
const sampleWindow = 3000;
export type TransferDisplay = TransferProgress & { speed?: number };

export function observeTransfer(publish: (progress: TransferDisplay | null) => void, signal: AbortSignal) {
  let latest: TransferProgress | undefined;
  let speed: number | undefined;
  let lastByteAt: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const samples: { time: number; bytes: number }[] = [];

  function stopSampling() {
    clearInterval(timer);
    timer = undefined;
    samples.length = 0;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    stopSampling();
    signal.removeEventListener('abort', stop);
    publish(null);
  }

  function sample() {
    if (!latest || stopped || signal.aborted) return;
    const now = performance.now();
    samples.push({ time: now, bytes: latest.transferred });
    const cutoff = now - sampleWindow;
    while (samples.length > 1 && samples[1].time <= cutoff) samples.shift();
    const [first, next] = samples;
    const elapsed = now - Math.max(cutoff, first.time);
    if (lastByteAt === undefined || elapsed <= 0) return;

    // Interpolate at the window edge if the interval fires late.
    const baseline = first.time < cutoff && next
      ? first.bytes + (next.bytes - first.bytes) * (cutoff - first.time) / (next.time - first.time)
      : first.bytes;
    const rate = now - lastByteAt >= sampleWindow
      ? 0
      : Math.round((latest.transferred - baseline) * 1000 / elapsed);
    if (rate !== speed) {
      speed = rate;
      publish({ ...latest, speed });
    }
  }

  const update: TransferProgressListener = (progress) => {
    if (stopped || signal.aborted) return;
    if (!progress) { stop(); return; }
    if (latest?.networkComplete) return;
    const now = performance.now();
    if (progress.transferred > (latest?.transferred ?? 0)) lastByteAt = now;
    latest = progress;
    if (progress.networkComplete) {
      stopSampling();
      publish(progress);
    } else {
      if (timer === undefined) {
        samples.push({ time: now, bytes: 0 });
        timer = setInterval(sample, sampleInterval);
      }
      publish({ ...progress, speed });
    }
  };

  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return { update, stop };
}
