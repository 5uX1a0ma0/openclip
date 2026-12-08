export type TransferMode = 'upload' | 'browser' | 'local';
export type TransferPhase = 'prepare' | 'verify' | 'write' | 'session' | 'send' | 'response' | 'receive' | 'commit' | 'retry' | 'rateLimit';

export type GatewayTiming = {
  ingress?: number;
  gateway?: number;
  upstream?: number;
  upstreamRead?: number;
  egress?: number;
};

type TransferRequestKind = 'chunk' | 'session' | 'commit';
type TransferRequestTiming = { kind: TransferRequestKind; duration: number; server: GatewayTiming };
export type TransferReport = {
  mode: TransferMode;
  running: boolean;
  elapsed: number;
  active: TransferPhase[];
  durations: Partial<Record<TransferPhase, number>>;
  localOnly: number;
  rateLimitOnly: number;
  slowest?: TransferRequestTiming;
};

export type TransferDiagnostics = {
  start: (phase: TransferPhase) => () => void;
  request: (timing: TransferRequestTiming) => void;
};

function isLocal(phase: TransferPhase) {
  return phase === 'prepare' || phase === 'verify' || phase === 'write';
}

export function observeTransferDiagnostics(mode: TransferMode, publish: (report: TransferReport) => void, signal: AbortSignal) {
  const started = performance.now();
  const active = new Map<TransferPhase, number>();
  const durations: TransferReport['durations'] = {};
  let last = started;
  let localOnly = 0;
  let rateLimitOnly = 0;
  let slowest: TransferRequestTiming | undefined;
  let running = true;

  function accrue() {
    const now = performance.now();
    const interval = now - last;
    last = now;
    let local = false;
    let other = false;
    for (const phase of active.keys()) {
      durations[phase] = (durations[phase] ?? 0) + interval;
      if (isLocal(phase)) local = true;
      else other = true;
    }
    if (local && !other) localOnly += interval;
    if (active.size === 1 && active.has('rateLimit')) rateLimitOnly += interval;
  }

  function emit() {
    publish({ mode, running, elapsed: last - started, active: [...active.keys()], durations: { ...durations }, localOnly, rateLimitOnly, slowest });
  }

  const timer = setInterval(() => { accrue(); emit(); }, 250);
  function finish() {
    if (!running) return;
    accrue();
    running = false;
    active.clear();
    clearInterval(timer);
    signal.removeEventListener('abort', finish);
    emit();
  }
  if (signal.aborted) finish();
  else signal.addEventListener('abort', finish, { once: true });
  if (running) emit();

  return {
    finish,
    start(phase: TransferPhase) {
      let ended = !running;
      if (running) {
        accrue();
        active.set(phase, (active.get(phase) ?? 0) + 1);
        emit();
      }
      return () => {
        if (ended || !running) return;
        ended = true;
        accrue();
        const count = active.get(phase)!;
        if (count === 1) active.delete(phase);
        else active.set(phase, count - 1);
        emit();
      };
    },
    request(timing: TransferRequestTiming) {
      if (!running || (slowest && slowest.duration >= timing.duration)) return;
      accrue();
      slowest = timing;
      emit();
    }
  };
}

export async function measureTransferPhase<T>(diagnostics: TransferDiagnostics | undefined, phase: TransferPhase, action: () => T | Promise<T>): Promise<T> {
  const end = diagnostics?.start(phase);
  try { return await action(); }
  finally { end?.(); }
}

export const transferRequestLabels: Record<TransferRequestKind, string> = { chunk: '分片请求', session: '会话请求', commit: '提交请求' };

export function transferRequestStages(timing: TransferRequestTiming, mode: TransferMode) {
  const { server, duration, kind } = timing;
  const streaming = kind === 'chunk' && mode !== 'upload';
  const upstream = server.upstream === undefined && server.upstreamRead === undefined
    ? undefined : (server.upstream ?? 0) + (server.upstreamRead ?? 0);
  const complete = server.ingress !== undefined && server.gateway !== undefined && server.upstream !== undefined &&
    (!streaming || (server.upstreamRead !== undefined && server.egress !== undefined));
  const measured = (server.ingress ?? 0) + (server.gateway ?? 0) + (upstream ?? 0) + (server.egress ?? 0);
  return [
    { label: '已测 OpenList / 上游 I/O', duration: upstream },
    { label: '网关处理与排队', duration: server.gateway },
    streaming
      ? { label: '网关回写等待', duration: server.egress }
      : { label: '网关接收请求', duration: server.ingress },
    { label: '未定位的等待', duration: complete ? Math.max(0, duration - measured) : undefined }
  ];
}

export function transferDiagnosis(report: TransferReport) {
  const active = report.active;
  if (active.length && active.every(isLocal)) {
    if (active.includes('write')) return '正在本地写盘';
    if (active.includes('verify')) return '正在本地解密或校验';
    return '正在本地读取或加密';
  }
  if (active.includes('commit')) return '等待提交确认';
  if (active.includes('session')) return '等待建立上传会话';
  if (active.includes('send')) return '正在向网关发送密文';
  if (active.includes('receive')) return '正在接收网关密文';
  if (active.includes('response')) return '等待网关响应';
  if (active.includes('rateLimit')) return 'HTTP 429 限流，等待重试';
  if (active.includes('retry')) return '等待重试';
  if (!report.running) {
    const majority = Math.max(100, report.elapsed / 2);
    if (report.localOnly >= majority) return '主要耗在本地处理';
    if (report.rateLimitOnly >= majority) return '主要耗在 HTTP 429 限流等待';
  }
  const slowest = report.slowest;
  if (slowest) {
    const stages = transferRequestStages(slowest, report.mode);
    const longest = stages.reduce((a, b) => (a.duration ?? 0) >= (b.duration ?? 0) ? a : b);
    if ((longest.duration ?? 0) >= Math.max(100, slowest.duration / 2)) {
      const request = '最慢' + transferRequestLabels[slowest.kind];
      return longest === stages[3] ? request + '仍有较长等待待定位' : request + '主要耗在' + longest.label.replace('已测 ', '');
    }
    if (stages.every((stage) => stage.duration === undefined)) return '网关计时不可用';
  }
  return report.running ? '正在计时' : '暂未定位主要瓶颈';
}
