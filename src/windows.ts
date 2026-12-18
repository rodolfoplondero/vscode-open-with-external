import { spawn, SpawnOptions, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { isCompatibleHandler } from './compatibility';

export interface App { id: string; name: string; recommended: boolean }
export interface BridgeRequest { action: 'list' | 'open' | 'native'; filePath: string; handlerId?: string }
export type Runner = (request: BridgeRequest, signal?: AbortSignal) => Promise<string>;
export type DisposableRunner = Runner & { dispose(): void };
type Spawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const QUERY_TIMEOUT_MS = 30_000;

function powerShellExecutable(): string {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function powerShellArgs(extensionPath: string, worker: boolean): string[] {
  const args = [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Sta', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(extensionPath, 'scripts', 'bridge.ps1')
  ];
  if (worker) args.push('-Worker');
  return args;
}

export function createPowerShellRunner(extensionPath: string, spawnProcess: Spawner = spawn): Runner {
  return (request, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Only the packaged script is executable text. File paths and IDs go through stdin.
    const child = spawnProcess(powerShellExecutable(), powerShellArgs(extensionPath, false), {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      timeout: request.action === 'native' ? 0 : QUERY_TIMEOUT_MS, signal
    });
    let stdout = '', stderr = '', length = 0;
    let cancellation: Error | undefined;
    child.on('error', error => {
      // On abort, Node emits error before close. Drain before the next query.
      if (error.name === 'AbortError') cancellation = error;
      else reject(error);
    });
    child.stdin?.on('error', error => { if (!signal?.aborted) reject(error); });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const collect = (chunk: string, errorStream: boolean) => {
      length += Buffer.byteLength(chunk);
      if (length > MAX_RESPONSE_BYTES) {
        child.kill();
        reject(new Error('The Windows response exceeded the size limit.'));
        return;
      }
      if (errorStream) stderr += chunk; else stdout += chunk;
    };
    child.stdout?.on('data', chunk => collect(chunk, false));
    child.stderr?.on('data', chunk => collect(chunk, true));
    child.on('close', (code, signal) => {
      if (cancellation) { reject(cancellation); return; }
      if (code !== 0) {
        reject(new Error(signal
          ? 'The Windows query was interrupted or exceeded 30 seconds.'
          : (stderr.trim() || `PowerShell exited with code ${code}.`)));
      } else resolve(stdout.replace(/^\uFEFF/, '').trim());
    });
    child.stdin?.end(JSON.stringify(request), 'utf8');
  });
}

interface QueuedRequest {
  request: BridgeRequest;
  signal?: AbortSignal;
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
  cleanupAbort?: () => void;
}

interface ActiveRequest extends QueuedRequest {
  timer: ReturnType<typeof setTimeout>;
  abortError?: unknown;
  timedOut?: boolean;
  oversized?: boolean;
}

export function createPersistentPowerShellRunner(
  extensionPath: string,
  spawnProcess: Spawner = spawn,
  timeoutMs: number = QUERY_TIMEOUT_MS
): DisposableRunner {
  const oneShot = createPowerShellRunner(extensionPath, spawnProcess);
  const queue: QueuedRequest[] = [];
  let worker: ChildProcess | undefined;
  let active: ActiveRequest | undefined;
  let closing: Promise<void> | undefined;
  let resolveClosing: (() => void) | undefined;
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let spawnError: Error | undefined;
  let disposed = false;

  const killWorker = () => {
    if (!worker || closing) return;
    closing = new Promise<void>(resolve => { resolveClosing = resolve; });
    try { worker.kill(); } catch { /* Process may have already exited. */ }
  };

  const finishActive = (outcome: { value: string } | { error: unknown }) => {
    const current = active;
    if (!current) return;
    active = undefined;
    clearTimeout(current.timer);
    current.cleanupAbort?.();
    if ('value' in outcome) current.resolve(outcome.value);
    else current.reject(outcome.error);
  };

  const handleLine = (raw: string) => {
    const line = raw.replace(/^\uFEFF/, '').trim();
    if (!line || !active) return;
    try {
      const parsed = JSON.parse(line) as { ok?: boolean; data?: unknown; error?: unknown };
      if (parsed && parsed.ok === true && 'data' in parsed) {
        finishActive({ value: JSON.stringify(parsed.data) });
      } else if (parsed && parsed.ok === false && typeof parsed.error === 'string') {
        finishActive({ error: new Error(parsed.error) });
      } else {
        finishActive({ error: new Error('Invalid response from Windows.') });
      }
    } catch {
      finishActive({ error: new Error('Invalid response from Windows.') });
    }
    drain();
  };

  const ensureWorker = (): ChildProcess => {
    if (worker) return worker;
    stdoutBuffer = '';
    stderrBuffer = '';
    spawnError = undefined;
    const child = spawnProcess(powerShellExecutable(), powerShellArgs(extensionPath, true), {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    worker = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.on('error', error => {
      spawnError = error;
      if (worker === child) worker = undefined;
      finishActive({ error });
      const done = resolveClosing;
      closing = undefined;
      resolveClosing = undefined;
      done?.();
      drain();
    });
    child.stdin?.on('error', () => { /* Reported via close/error if an active request fails. */ });
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      if (Buffer.byteLength(stdoutBuffer) > MAX_RESPONSE_BYTES) {
        if (active) active.oversized = true;
        stdoutBuffer = '';
        killWorker();
        return;
      }
      let index: number;
      while ((index = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        handleLine(line);
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      if (Buffer.byteLength(stderrBuffer) + Buffer.byteLength(chunk) <= MAX_RESPONSE_BYTES) {
        stderrBuffer += chunk;
      }
    });
    child.on('close', (code, exitSignal) => {
      if (worker === child) worker = undefined;
      const current = active;
      if (current) {
        if (current.abortError !== undefined) finishActive({ error: current.abortError });
        else if (current.oversized) finishActive({ error: new Error('The Windows response exceeded the size limit.') });
        else if (current.timedOut) finishActive({ error: new Error('The Windows query was interrupted or exceeded 30 seconds.') });
        else if (spawnError) finishActive({ error: spawnError });
        else finishActive({ error: new Error(exitSignal
          ? 'The Windows query was interrupted or exceeded 30 seconds.'
          : (stderrBuffer.trim() || `PowerShell exited with code ${code}.`)) });
      }
      stdoutBuffer = '';
      stderrBuffer = '';
      const done = resolveClosing;
      closing = undefined;
      resolveClosing = undefined;
      done?.();
      drain();
    });
    return child;
  };

  const drain = () => {
    if (disposed || active || closing || queue.length === 0) return;
    const next = queue.shift()!;
    const timer = setTimeout(() => {
      if (active === current) {
        current.timedOut = true;
        killWorker();
      }
    }, timeoutMs);
    const current: ActiveRequest = { ...next, timer };
    active = current;
    const child = ensureWorker();
    if (!worker) return;
    child.stdin?.write(JSON.stringify(current.request) + '\n', 'utf8');
  };

  const runner = ((request: BridgeRequest, signal?: AbortSignal): Promise<string> => {
    if (request.action === 'native') return oneShot(request, signal);
    return new Promise((resolve, reject) => {
      if (disposed) { reject(new Error('The Windows worker has been disposed.')); return; }
      try { signal?.throwIfAborted(); } catch (error) { reject(error); return; }
      const entry: QueuedRequest = { request, signal, resolve, reject };
      if (signal) {
        const onAbort = () => {
          const queuedIndex = queue.indexOf(entry);
          if (queuedIndex !== -1) {
            queue.splice(queuedIndex, 1);
            reject(signal.reason);
            return;
          }
          if (active && active.request === entry.request && active.resolve === entry.resolve) {
            active.abortError = signal.reason;
            killWorker();
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      queue.push(entry);
      drain();
    });
  }) as DisposableRunner;

  runner.dispose = () => {
    disposed = true;
    while (queue.length > 0) {
      const entry = queue.shift()!;
      entry.cleanupAbort?.();
      entry.reject(new Error('The Windows worker has been disposed.'));
    }
    if (worker) {
      const child = worker;
      worker = undefined;
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  };

  return runner;
}

interface Query { promise: Promise<App[]>; controller: AbortController; pending: number; keepAlive: number }

export class WindowsBridge {
  private readonly run: Runner;
  private readonly disposeRunner?: () => void;
  private readonly cache = new Map<string, { apps: App[]; savedAt: number }>();
  private readonly inflight = new Map<string, Query>();
  constructor(
    extensionPath: string, runner?: Runner,
    private readonly cacheMinutes: () => number = () => 0,
    private readonly now: () => number = Date.now
  ) {
    if (runner) {
      this.run = runner;
    } else {
      const persistent = createPersistentPowerShellRunner(extensionPath);
      this.run = persistent;
      this.disposeRunner = () => persistent.dispose();
    }
  }
  dispose(): void {
    this.clearCache();
    this.disposeRunner?.();
  }
  /** The cached list for this format, even when older than the configured duration. */
  peek(filePath: string): { apps: App[]; stale: boolean } | undefined {
    const key = path.win32.extname(filePath).toLowerCase();
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    const minutes = this.cacheMinutes();
    if (!Number.isFinite(minutes) || minutes <= 0) {
      this.cache.delete(key);
      return undefined;
    }
    return {
      apps: entry.apps.map(app => ({ ...app })),
      stale: this.now() - entry.savedAt >= minutes * 60_000
    };
  }
  /** The cached list only while it is still fresh. */
  getCached(filePath: string): App[] | undefined {
    const entry = this.peek(filePath);
    return entry && !entry.stale ? entry.apps : undefined;
  }
  invalidate(filePath: string): void {
    const key = path.win32.extname(filePath).toLowerCase();
    this.cache.delete(key);
    this.inflight.delete(key || filePath.toLowerCase());
  }
  clearCache(): void { this.cache.clear(); this.inflight.clear(); }
  /**
   * Lists applications for a file. Concurrent calls for one format share one Windows query.
   * A call without a signal keeps the query alive; the query stops only when every caller
   * that passed a signal has aborted and no caller without one is waiting.
   * `force` skips a fresh cached list and queries Windows again.
   */
  async list(filePath: string, signal?: AbortSignal, force = false): Promise<App[]> {
    signal?.throwIfAborted();
    if (!force) {
      const cached = this.getCached(filePath);
      if (cached) return cached;
    }
    const key = path.win32.extname(filePath).toLowerCase() || filePath.toLowerCase();
    // A forced refresh must not return a result that started before the request.
    let query = force ? undefined : this.inflight.get(key);
    if (!query) query = this.start(filePath, key);
    return this.wait(query, key, signal);
  }
  private start(filePath: string, key: string): Query {
    const controller = new AbortController();
    const query: Query = {
      controller, pending: 0, keepAlive: 0,
      promise: this.query(filePath, controller.signal, () => this.inflight.get(key) === query).finally(() => {
        if (this.inflight.get(key) === query) this.inflight.delete(key);
      })
    };
    query.promise.catch(() => { /* Each waiter reports the failure; this keeps it from being unhandled. */ });
    this.inflight.set(key, query);
    return query;
  }
  private wait(query: Query, key: string, signal?: AbortSignal): Promise<App[]> {
    if (!signal) { query.keepAlive++; return query.promise; }
    query.pending++;
    return new Promise<App[]>((resolve, reject) => {
      const onAbort = () => {
        query.pending--;
        if (query.pending === 0 && query.keepAlive === 0) {
          if (this.inflight.get(key) === query) this.inflight.delete(key);
          query.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      query.promise.then(apps => { signal.removeEventListener('abort', onAbort); resolve(apps); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); });
    });
  }
  private async query(filePath: string, signal: AbortSignal, isCurrent: () => boolean): Promise<App[]> {
    let parsed: unknown;
    try {
      const response = await this.run({ action: 'list', filePath }, signal);
      signal.throwIfAborted();
      parsed = JSON.parse(response);
    }
    catch (error) {
      if (error instanceof SyntaxError) throw new Error('Invalid response from Windows.');
      throw error;
    }
    if (!Array.isArray(parsed) || parsed.some(item =>
      !item || typeof item.id !== 'string' || !item.id ||
      typeof item.name !== 'string' || !item.name || typeof item.recommended !== 'boolean')) {
      throw new Error('Invalid response from Windows.');
    }
    const unique = new Map<string, App>();
    for (const item of parsed as App[]) {
      if (item.recommended && isCompatibleHandler(filePath, item.id) && !unique.has(item.id)) unique.set(item.id, item);
    }
    const apps = [...unique.values()].sort((a, b) =>
      Number(b.recommended) - Number(a.recommended) || a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id));
    const key = path.win32.extname(filePath).toLowerCase();
    const minutes = this.cacheMinutes();
    // A query replaced by a refresh, or detached by invalidate() or clearCache(), must not refill the cache.
    if (isCurrent() && key && apps.length > 0 && Number.isFinite(minutes) && minutes > 0) {
      this.cache.set(key, { apps: apps.map(app => ({ ...app })), savedAt: this.now() });
    }
    return apps;
  }
  async open(filePath: string, handlerId: string): Promise<void> {
    try {
      if (!isCompatibleHandler(filePath, handlerId)) {
        throw new Error('The selected application is not a recognized DOCX document editor.');
      }
      await this.run({ action: 'open', filePath, handlerId });
    } catch (error) {
      this.invalidate(filePath);
      throw error;
    }
  }
  async native(filePath: string): Promise<void> {
    try { await this.run({ action: 'native', filePath }); }
    finally { this.invalidate(filePath); }
  }
}
