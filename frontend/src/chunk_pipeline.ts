import { abortError } from './abort';

export type PipelineOptions = {
  consumeConcurrency?: number;
  capacity?: number;
  ordered?: boolean;
  signal?: AbortSignal;
  onFailure?: () => void;
  networkConcurrency?: () => number;
  preparationConcurrency?: () => number;
};

// Capacity counts preparation, ready buffers and active consumers together.
export async function runOrderedChunkPipeline<T, R>(
  count: number,
  prepareConcurrency: number,
  prepare: (index: number) => Promise<T>,
  consume: (value: T, index: number) => Promise<R>,
  options: PipelineOptions = {}
): Promise<R[]> {
  if (count <= 0) return [];
  const preparation = Math.max(1, Math.floor(prepareConcurrency) || 1);
  const consumption = Math.max(1, options.consumeConcurrency || 1);
  const capacity = Math.max(1, options.capacity || preparation);
  const ready = new Map<number, T>();
  const results = new Array<R>(count);
  let next = 0;
  let orderedIndex = 0;
  let preparing = 0;
  let consuming = 0;
  let finished = 0;
  let failed = false;
  let failure: unknown;
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      if (!failed) {
        failed = true;
        failure = error;
        options.onFailure?.();
      }
      pump();
    };
    const abort = () => fail(abortError());
    const finish = () => options.signal?.removeEventListener('abort', abort);
    const pump = () => {
      if (failed) {
        ready.clear();
        if (!preparing && !consuming) { finish(); reject(failure); }
        return;
      }
      if (finished === count) { finish(); resolve(results); return; }
      while (next < count && preparing < Math.min(preparation, options.preparationConcurrency?.() || preparation) && preparing + ready.size + consuming < capacity) {
        const index = next++;
        preparing++;
        void Promise.resolve().then(() => { if (failed) throw failure; return prepare(index); }).then((value) => {
          preparing--; if (!failed) ready.set(index, value); pump();
        }, (error) => { preparing--; fail(error); });
      }
      const allowed = Math.min(consumption, options.networkConcurrency?.() || consumption);
      while (consuming < allowed && ready.size) {
        const index = options.ordered === false ? ready.keys().next().value! : orderedIndex;
        if (!ready.has(index)) break;
        const value = ready.get(index)!;
        ready.delete(index);
        consuming++;
        orderedIndex++;
        void Promise.resolve().then(() => { if (failed) throw failure; return consume(value, index); }).then((result) => {
          consuming--; results[index] = result; finished++; pump();
        }, (error) => { consuming--; fail(error); });
      }
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort(); else pump();
  });
}
