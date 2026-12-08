import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChunkMeter, observeTransfer, type TransferDisplay, type TransferProgress } from './transfer_progress';

afterEach(() => vi.useRealTimers());

describe('chunk transfer progress', () => {
  it('accounts for concurrent requests and retransmissions without counting duplicates', async () => {
    const publish = vi.fn<(progress: TransferProgress | null) => void>();
    const meter = createChunkMeter([100, 200], publish);
    const first = meter.chunk(0);
    const second = meter.chunk(1);
    let reportFirst!: (value: { loaded: number }) => void;
    let reportSecond!: typeof reportFirst;
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: () => void;
    const failed = first.request((report) => {
      reportFirst = report;
      return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    });
    const pending = second.request((report) => {
      reportSecond = report;
      return new Promise<void>((resolve) => { resolveSecond = resolve; });
    });

    reportFirst({ loaded: 60 });
    reportSecond({ loaded: 170 });
    reportFirst({ loaded: 40 });
    reportSecond({ loaded: 170 });
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith({ loaded: 230, total: 300, transferred: 230, networkComplete: false });

    const checked = expect(failed).rejects.toThrow('retry');
    rejectFirst(new Error('retry'));
    await checked;
    first.reset();
    reportFirst({ loaded: 100 });
    expect(publish).toHaveBeenLastCalledWith({ loaded: 170, total: 300, transferred: 230, networkComplete: false });

    await first.request(async (report) => { report({ loaded: 100 }); });
    first.complete();
    expect(publish).toHaveBeenLastCalledWith({ loaded: 270, total: 300, transferred: 330, networkComplete: false });
    resolveSecond();
    await pending;
    second.complete();
    expect(publish).toHaveBeenLastCalledWith({ loaded: 300, total: 300, transferred: 360, networkComplete: true });
  });

  it('ignores results from pending requests after a terminal failure', async () => {
    const publish = vi.fn();
    const meter = createChunkMeter([100, 200], publish);
    const chunk = meter.chunk(1);
    await chunk.request(async (report) => {
      report({ loaded: 50 });
      meter.stop();
      report({ loaded: 180 });
    });
    chunk.complete();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith(null);
  });
});

describe('transfer speed', () => {
  function start(signal = new AbortController().signal) {
    const publish = vi.fn<(progress: TransferDisplay | null) => void>();
    const observer = observeTransfer(publish, signal);
    const progress = (loaded: number, transferred = loaded, networkComplete = false) => {
      observer.update({ loaded, total: 100_000, transferred, networkComplete });
    };
    progress(0);
    return { ...observer, publish, progress, latest: () => publish.mock.lastCall?.[0] };
  }

  it('samples every 250 ms over a three-second window and goes idle without new events', () => {
    vi.useFakeTimers();
    const transfer = start();
    vi.advanceTimersByTime(50);
    for (let i = 1; i <= 100; i++) transfer.progress(i * 100);
    vi.advanceTimersByTime(199);
    expect(transfer.latest()?.speed).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(transfer.latest()?.speed).toBe(40_000);

    vi.advanceTimersByTime(1_250);
    transfer.progress(5_000, 10_000); // Roll back a failed chunk, retaining its network bytes.
    for (let i = 1; i <= 100; i++) transfer.progress(5_000 + i * 100, 10_000 + i * 100);
    vi.advanceTimersByTime(1_500);
    expect(transfer.latest()?.speed).toBe(6_667);
    vi.advanceTimersByTime(250);
    expect(transfer.latest()?.speed).toBe(3_333);
    vi.advanceTimersByTime(1_250);
    expect(transfer.latest()?.speed).toBe(0);
    transfer.stop();
  });

  it('keeps completed progress, starts a new file with a clean clock, and ignores late events', () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const first = start(controller.signal);
    first.progress(20_000);
    vi.advanceTimersByTime(250);
    expect(first.latest()?.speed).toBe(80_000);
    first.progress(100_000, 100_000, true);
    expect(first.latest()).toEqual({ loaded: 100_000, total: 100_000, transferred: 100_000, networkComplete: true });
    const finished = first.publish.mock.calls.length;
    vi.advanceTimersByTime(3500);
    first.progress(90_000);
    expect(first.publish).toHaveBeenCalledTimes(finished);

    first.stop();
    const second = start(controller.signal);
    vi.advanceTimersByTime(250);
    expect(second.latest()?.speed).toBeUndefined();
    second.progress(50);
    vi.advanceTimersByTime(250);
    expect(second.latest()?.speed).toBe(100);
    controller.abort();
    const aborted = second.publish.mock.calls.length;
    second.progress(80);
    vi.advanceTimersByTime(5000);
    expect(second.publish).toHaveBeenCalledTimes(aborted);
    expect(second.latest()).toBeNull();
  });
});
