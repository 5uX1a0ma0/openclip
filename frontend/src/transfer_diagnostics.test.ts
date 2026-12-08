import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeTransferDiagnostics, transferDiagnosis, transferRequestStages, type TransferReport } from './transfer_diagnostics';

afterEach(() => vi.useRealTimers());

describe('transfer diagnostics', () => {
  it('counts concurrent phases once and identifies time spent only on the device', () => {
    vi.useFakeTimers();
    const publish = vi.fn<(report: TransferReport) => void>();
    const observer = observeTransferDiagnostics('local', publish, new AbortController().signal);
    const first = observer.start('prepare');
    vi.advanceTimersByTime(100);
    const second = observer.start('prepare');
    vi.advanceTimersByTime(100);
    const response = observer.start('response');
    vi.advanceTimersByTime(100);
    first();
    vi.advanceTimersByTime(100);
    second();
    vi.advanceTimersByTime(200);
    response();
    observer.start('write');
    expect(transferDiagnosis(publish.mock.lastCall![0])).toBe('正在本地写盘');
    vi.advanceTimersByTime(400);
    observer.finish();
    const report = publish.mock.lastCall![0];
    expect(report).toMatchObject({ elapsed: 1000, durations: { prepare: 400, response: 400, write: 400 }, localOnly: 600, running: false });
    expect(transferDiagnosis(report)).toBe('主要耗在本地处理');
  });

  it.each([
    [{ ingress: 10, gateway: 20, upstream: 50, upstreamRead: 820, egress: 10 }, '主要耗在OpenList / 上游 I/O'],
    [{ ingress: 10, gateway: 870, upstream: 20, upstreamRead: 10, egress: 10 }, '主要耗在网关处理与排队'],
    [{ ingress: 10, gateway: 20, upstream: 50, upstreamRead: 10, egress: 850 }, '主要耗在网关回写等待'],
    [{ ingress: 10, gateway: 20, upstream: 50, upstreamRead: 10, egress: 10 }, '仍有较长等待待定位'],
    [{}, '网关计时不可用']
  ] as const)('explains a slow request with the available timings %j', (server, expected) => {
    const publish = vi.fn<(report: TransferReport) => void>();
    const observer = observeTransferDiagnostics('browser', publish, new AbortController().signal);
    const slowest = { kind: 'chunk', duration: 1000, server } as const;
    observer.request(slowest);
    observer.request({ kind: 'chunk', duration: 50, server: {} });
    observer.finish();
    const report = publish.mock.lastCall![0];
    expect(report.slowest).toBe(slowest);
    expect(transferDiagnosis(report)).toContain(expected);
  });

  it('leaves unaccounted time unknown when the download lacks body timings', () => {
    const sample = { kind: 'chunk', duration: 1000, server: { ingress: 5, gateway: 10, upstream: 50 } } as const;
    expect(transferRequestStages(sample, 'browser').map(stage => stage.duration)).toEqual([50, 10, undefined, undefined]);
  });

  it('freezes the last report on cancellation and ignores late callbacks', () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const publish = vi.fn<(report: TransferReport) => void>();
    const observer = observeTransferDiagnostics('upload', publish, controller.signal);
    const end = observer.start('send');
    vi.advanceTimersByTime(125);
    controller.abort();
    expect(publish.mock.lastCall?.[0]).toMatchObject({ elapsed: 125, durations: { send: 125 }, running: false, active: [] });
    const calls = publish.mock.calls.length;
    end();
    observer.request({ kind: 'chunk', duration: 500, server: {} });
    vi.advanceTimersByTime(500);
    expect(publish).toHaveBeenCalledTimes(calls);
  });
});
