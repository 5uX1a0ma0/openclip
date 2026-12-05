import { describe, expect, it } from 'vitest';
import { runOrderedChunkPipeline } from './chunk_pipeline';

describe('ordered chunk pipeline', () => {
  it('limits preparation and consumes chunks in order', async () => {
    let active = 0;
    let peak = 0;
    const consumed: number[] = [];

    const results = await runOrderedChunkPipeline(
      6,
      2,
      async (index) => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(index % 2 === 0 ? 10 : 1);
        active -= 1;
        return index;
      },
      async (value, index) => {
        consumed.push(index);
        return value * 2;
      }
    );

    expect(peak).toBeLessThanOrEqual(2);
    expect(consumed).toEqual([0, 1, 2, 3, 4, 5]);
    expect(results).toEqual([0, 2, 4, 6, 8, 10]);
  });

  it('stops consuming after a preparation failure', async () => {
    const consumed: number[] = [];

    await expect(
      runOrderedChunkPipeline(
        4,
        2,
        async (index) => {
          if (index === 1) {
            throw new Error('prepare failed');
          }
          return index;
        },
        async (value) => {
          consumed.push(value);
          return value;
        }
      )
    ).rejects.toThrow('prepare failed');

    expect(consumed).not.toContain(1);
  });

  it('waits for an in-flight consumer before reporting a later preparation failure', async () => {
    let consumeFinished = false;

    await expect(
      runOrderedChunkPipeline(
        3,
        2,
        async (index) => {
          if (index === 1) {
            await delay(5);
            throw new Error('later prepare failed');
          }
          return index;
        },
        async (value) => {
          await delay(15);
          consumeFinished = value === 0;
          return value;
        }
      )
    ).rejects.toThrow('later prepare failed');

    expect(consumeFinished).toBe(true);
  });
});

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

describe('concurrent transfer pipeline', () => {
  it('runs multiple consumers and keeps sequence-indexed results with bounded buffers', async () => {
    let buffered = 0; let peakBuffered = 0; let active = 0; let peakActive = 0;
    const result = await runOrderedChunkPipeline(12, 2, async (index) => {
      buffered++; peakBuffered = Math.max(peakBuffered, buffered); await delay(index % 3); return index;
    }, async (value) => {
      active++; peakActive = Math.max(peakActive, active); await delay(15 - value % 5);
      active--; buffered--; return value;
    }, { capacity: 5, consumeConcurrency: 3, ordered: false });
    expect(result).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(peakActive).toBe(3); expect(peakBuffered).toBeLessThanOrEqual(5);
  });
  it('stops new scheduling and waits for in-flight work on cancellation', async () => {
    const controller = new AbortController(); const started: number[] = [];
    let finished = 0;
    const pending = runOrderedChunkPipeline(20, 2, async index => { started.push(index); await delay(10); finished++; return index; },
      async value => value, { signal: controller.signal, capacity: 4, consumeConcurrency: 3 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(started).toHaveLength(0); expect(finished).toBe(0);
  });
  it('waits for all concurrent consumers after one fails', async () => {
    let settled = 0;
    await expect(runOrderedChunkPipeline(6, 2, async i => i, async i => {
      await delay(i === 0 ? 5 : 20); settled++; if (i === 0) throw new Error('upload failed'); return i;
    }, { ordered: false, consumeConcurrency: 3, capacity: 5 })).rejects.toThrow('upload failed');
    expect(settled).toBe(3);
  });
});
