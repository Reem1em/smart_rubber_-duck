import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetPythonRuntimeForTests,
  executePython,
  getPyodideCdnCandidates,
  getPythonRuntimeStatus,
  PER_CDN_LOAD_TIMEOUT_MS,
  PYODIDE_CDN_URLS,
  PYODIDE_VERSION,
  PYTHON_HARNESS,
  PYTHON_RUNTIME_UNAVAILABLE,
  PythonRuntimeError,
  type PythonRuntimeStatus,
  retryPythonRuntime,
  subscribePythonRuntimeStatus,
} from './pyodideRunner';

interface FakeWorkerRecord {
  workerUrl: string;
  indexURL: string;
  terminated: boolean;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage: (msg: unknown) => void;
  terminate: () => void;
}

describe('pyodideRunner configuration & real Vite worker architecture', () => {
  it('keeps package.json aligned and includes 0.27.5 CDNs plus 0.26.4 safety-net fallback', () => {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declaredPyodide = pkg.dependencies?.pyodide ?? pkg.devDependencies?.pyodide;
    if (declaredPyodide) {
      expect(declaredPyodide.replace(/^[\^~]/, '')).toBe(PYODIDE_VERSION);
    }

    expect(PYODIDE_CDN_URLS.length).toBeGreaterThanOrEqual(4);
    expect(PYODIDE_CDN_URLS.slice(0, 3).every((u) => u.includes(PYODIDE_VERSION))).toBe(true);
    expect(PYODIDE_CDN_URLS[PYODIDE_CDN_URLS.length - 1]).toBe('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/');
    for (const url of PYODIDE_CDN_URLS) {
      expect(url.startsWith('https://')).toBe(true);
      expect(url.endsWith('/')).toBe(true);
      // cdnjs returns 403 for python_stdlib.zip; ensure it is not in the fallback list.
      expect(url).not.toContain('cdnjs.cloudflare.com');
    }
  });

  it('uses a real Vite Web Worker module URL instead of blob: URL.createObjectURL', () => {
    const runnerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/pyodideRunner.ts'), 'utf8');
    expect(runnerSrc).toContain("new URL('./pyodide.worker.ts', import.meta.url)");
    expect(runnerSrc).not.toContain('createObjectURL');
    expect(runnerSrc).not.toContain('new Blob(');
  });

  it('loads pyodide.js via importScripts and invokes loadPyodide with explicit indexURL and stdLibURL', async () => {
    const workerTs = fs.readFileSync(path.resolve(process.cwd(), 'src/services/pyodide.worker.ts'), 'utf8');
    const compiled = ts.transpileModule(workerTs, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;

    // Classic worker compatibility: must not contain ESM import/export statements.
    expect(compiled).not.toMatch(/^\s*(import|export)\s/m);

    const base = PYODIDE_CDN_URLS[0];
    const runPythonMock = vi.fn();
    const destroyMock = vi.fn();
    const quacklyRunMock = vi.fn(() => JSON.stringify({ output: 'ok\n', error: null, checks: [] }));
    const loadPyodideMock = vi.fn(async (_opts: { indexURL: string; stdLibURL?: string }) => ({
      runPython: runPythonMock,
      globals: {
        get: vi.fn((name: string) => {
          expect(name).toBe('__quackly_run');
          return Object.assign(quacklyRunMock, { destroy: destroyMock });
        }),
      },
    }));
    const importScriptsMock = vi.fn((url: string) => {
      if (url === `${base}pyodide.js`) {
        (context as { loadPyodide?: unknown }).loadPyodide = loadPyodideMock;
      }
    });
    const postMessageMock = vi.fn();
    const selfObj: { onmessage: ((ev: MessageEvent) => Promise<void>) | null; postMessage: typeof postMessageMock } = {
      onmessage: null,
      postMessage: postMessageMock,
    };
    const context: Record<string, unknown> = {
      self: selfObj,
      globalThis: undefined,
      WebAssembly: {},
      importScripts: importScriptsMock,
    };
    context.globalThis = context;

    vm.runInNewContext(compiled, context);
    expect(typeof selfObj.onmessage).toBe('function');

    await selfObj.onmessage!({
      data: { type: 'init', indexURL: base.replace(/\/$/, ''), harness: PYTHON_HARNESS },
    } as MessageEvent);
    await new Promise((r) => setTimeout(r, 0));

    expect(importScriptsMock).toHaveBeenCalledWith(`${base}pyodide.js`);
    expect(loadPyodideMock).toHaveBeenCalledWith({
      indexURL: base,
      stdLibURL: `${base}python_stdlib.zip`,
    });
    expect(runPythonMock).toHaveBeenCalledWith(PYTHON_HARNESS);
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'ready', indexURL: base });

    await selfObj.onmessage!({
      data: { type: 'run', id: 7, code: 'print("ok")', stdin: '', samples: [] },
    } as MessageEvent);
    expect(quacklyRunMock).toHaveBeenCalledWith('print("ok")', '', '[]');
    expect(destroyMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith({
      type: 'result',
      id: 7,
      raw: { output: 'ok\n', error: null, checks: [] },
    });
  });

  it('catches importScripts failure inside pyodide.worker.ts and emits init-error for fallback', async () => {
    const workerTs = fs.readFileSync(path.resolve(process.cwd(), 'src/services/pyodide.worker.ts'), 'utf8');
    const compiled = ts.transpileModule(workerTs, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;

    const base = PYODIDE_CDN_URLS[0];
    const postMessageMock = vi.fn();
    const selfObj: { onmessage: ((ev: MessageEvent) => Promise<void>) | null; postMessage: typeof postMessageMock } = {
      onmessage: null,
      postMessage: postMessageMock,
    };
    const context: Record<string, unknown> = {
      self: selfObj,
      globalThis: undefined,
      WebAssembly: {},
      importScripts: vi.fn(() => {
        throw new Error('NetworkError: failed to load pyodide.js');
      }),
    };
    context.globalThis = context;

    vm.runInNewContext(compiled, context);
    await selfObj.onmessage!({
      data: { type: 'init', indexURL: base, harness: PYTHON_HARNESS },
    } as MessageEvent);
    await new Promise((r) => setTimeout(r, 0));

    expect(postMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'init-error',
        indexURL: base,
        message: expect.stringContaining(`importScripts failed for ${base}pyodide.js`),
      })
    );
  });

  it('orders preferred working CDN first when supplied', () => {
    const fourth = PYODIDE_CDN_URLS[3];
    const ordered = getPyodideCdnCandidates(fourth);
    expect(ordered[0]).toBe(fourth);
    expect(ordered).toHaveLength(PYODIDE_CDN_URLS.length);
  });
});

describe('pyodideRunner CDN fallback, expanded error logging, timeout, and retry', () => {
  let createdWorkers: FakeWorkerRecord[] = [];
  let workerBehavior: (record: FakeWorkerRecord, attemptIndex: number, initMsg: { indexURL: string }) => void;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetPythonRuntimeForTests();
    createdWorkers = [];
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    class FakeWorker {
      record: FakeWorkerRecord;
      constructor(url: URL | string) {
        const idx = createdWorkers.length;
        const record: FakeWorkerRecord = {
          workerUrl: String(url),
          indexURL: '',
          terminated: false,
          onmessage: null,
          onerror: null,
          postMessage: (rawMsg: unknown) => {
            const msg = rawMsg as { type?: string; indexURL?: string; id?: number };
            if (msg?.type === 'init') {
              record.indexURL = msg.indexURL ?? '';
              workerBehavior?.(record, idx, { indexURL: record.indexURL });
              return;
            }
            if (msg?.type === 'run') {
              queueMicrotask(() => {
                record.onmessage?.({
                  data: {
                    type: 'result',
                    id: msg.id,
                    raw: { output: '42\n', error: null, checks: [] },
                  },
                } as MessageEvent);
              });
            }
          },
          terminate: () => {
            record.terminated = true;
          },
        };
        this.record = record;
        createdWorkers.push(record);
      }
      set onmessage(fn: ((event: MessageEvent) => void) | null) {
        this.record.onmessage = fn;
      }
      get onmessage() {
        return this.record.onmessage;
      }
      set onerror(fn: ((event: ErrorEvent) => void) | null) {
        this.record.onerror = fn;
      }
      get onerror() {
        return this.record.onerror;
      }
      postMessage(msg: unknown) {
        this.record.postMessage(msg);
      }
      terminate() {
        this.record.terminate();
      }
    }

    vi.stubGlobal('Worker', FakeWorker);
  });

  afterEach(() => {
    __resetPythonRuntimeForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    errorSpy.mockRestore();
  });

  it('falls back automatically through all CDNs up to 0.26.4 safety net and logs expanded error string', async () => {
    workerBehavior = (record, attemptIndex) => {
      queueMicrotask(() => {
        if (attemptIndex < 3) {
          record.onmessage?.({
            data: { type: 'init-error', message: `importScripts failed for ${record.indexURL}pyodide.js` },
          } as MessageEvent);
        } else {
          record.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
        }
      });
    };

    const result = await executePython('print(42)');
    expect(result).toEqual({ success: true, output: '42\n' });
    expect(createdWorkers).toHaveLength(4);
    expect(createdWorkers[0].workerUrl).not.toContain('blob:');
    expect(createdWorkers[0].terminated).toBe(true);
    expect(createdWorkers[3].indexURL).toBe('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/');
    expect(getPythonRuntimeStatus()).toBe('ready');

    const logged = errorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(logged).toContain(`indexURL=${PYODIDE_CDN_URLS[0]}`);
    expect(logged).toContain(`reason=importScripts failed for ${PYODIDE_CDN_URLS[0]}pyodide.js`);
    expect(logged).toContain(`"indexURL":"${PYODIDE_CDN_URLS[0]}"`);
  });

  it('falls back on per-CDN timeout and throws PythonRuntimeError only after all CDNs fail', async () => {
    const statuses: PythonRuntimeStatus[] = [];
    const unsubscribe = subscribePythonRuntimeStatus((s) => statuses.push(s));

    // CDN 0 hangs (timeout), CDN 1 emits worker.onerror, CDNs 2 & 3 emit init-error.
    workerBehavior = (record, attemptIndex) => {
      if (attemptIndex === 1) {
        queueMicrotask(() => {
          record.onerror?.({ message: 'CORS blocked' } as ErrorEvent);
        });
      } else if (attemptIndex >= 2) {
        queueMicrotask(() => {
          record.onmessage?.({
            data: { type: 'init-error', message: 'Network error' },
          } as MessageEvent);
        });
      }
    };

    const runPromise = executePython('print(1)');
    // Catch early so Vitest does not flag a momentary unhandled rejection while advancing timers.
    const caught = runPromise.catch((err) => err);

    await vi.advanceTimersByTimeAsync(PER_CDN_LOAD_TIMEOUT_MS + 10);
    const err = await caught;
    unsubscribe();

    expect(err).toBeInstanceOf(PythonRuntimeError);
    expect((err as PythonRuntimeError).message).toBe(PYTHON_RUNTIME_UNAVAILABLE);
    expect((err as PythonRuntimeError).failures).toHaveLength(PYODIDE_CDN_URLS.length);
    expect(createdWorkers).toHaveLength(PYODIDE_CDN_URLS.length);
    expect(createdWorkers.every((w) => w.terminated)).toBe(true);
    expect(statuses).toEqual(['loading', 'error']);

    const logged = errorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(logged).toContain('[pyodide] All Pyodide CDNs failed to initialize');
    for (const url of PYODIDE_CDN_URLS) {
      expect(logged).toContain(url);
    }
  });

  it('re-initializes cleanly on retryPythonRuntime without page reload', async () => {
    let shouldFail = true;
    workerBehavior = (record) => {
      queueMicrotask(() => {
        if (shouldFail) {
          record.onmessage?.({
            data: { type: 'init-error', message: 'Offline' },
          } as MessageEvent);
        } else {
          record.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
        }
      });
    };

    await expect(executePython('print(1)')).rejects.toThrow(PYTHON_RUNTIME_UNAVAILABLE);
    expect(getPythonRuntimeStatus()).toBe('error');

    shouldFail = false;
    await retryPythonRuntime();
    expect(getPythonRuntimeStatus()).toBe('ready');

    const res = await executePython('print(42)');
    expect(res).toEqual({ success: true, output: '42\n' });
  });
});
