import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetPythonRuntimeForTests,
  buildWorkerSource,
  executePython,
  getPyodideCdnCandidates,
  getPythonRuntimeStatus,
  PER_CDN_LOAD_TIMEOUT_MS,
  PYODIDE_CDN_URLS,
  PYODIDE_VERSION,
  PYTHON_RUNTIME_UNAVAILABLE,
  PythonRuntimeError,
  type PythonRuntimeStatus,
  retryPythonRuntime,
  subscribePythonRuntimeStatus,
} from './pyodideRunner';

interface FakeWorkerRecord {
  indexURL: string;
  scriptSource: string;
  terminated: boolean;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage: (msg: { id: number; code: string; stdin: string; samples: unknown[] }) => void;
  terminate: () => void;
}

describe('pyodideRunner configuration & version consistency', () => {
  it('keeps package.json and CDN indexURLs aligned on PYODIDE_VERSION', () => {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declaredPyodide = pkg.dependencies?.pyodide ?? pkg.devDependencies?.pyodide;
    if (declaredPyodide) {
      expect(declaredPyodide.replace(/^[\^~]/, '')).toBe(PYODIDE_VERSION);
    }

    expect(PYODIDE_CDN_URLS.length).toBeGreaterThanOrEqual(2);
    for (const url of PYODIDE_CDN_URLS) {
      expect(url.startsWith('https://')).toBe(true);
      expect(url.endsWith('/')).toBe(true);
      expect(url).toContain(PYODIDE_VERSION);
      // cdnjs returns 403 for python_stdlib.zip; ensure it is not in the fallback list.
      expect(url).not.toContain('cdnjs.cloudflare.com');
    }
  });

  it('builds worker source using direct importScripts(indexURL + pyodide.js) and explicit trailing-slash indexURL', async () => {
    const baseWithoutSlash = PYODIDE_CDN_URLS[0].replace(/\/$/, '');
    const expectedBase = `${baseWithoutSlash}/`;
    const src = buildWorkerSource(baseWithoutSlash);

    expect(src).toContain(`const INDEX_URL = ${JSON.stringify(expectedBase)}`);
    expect(src).toContain("const scriptUrl = INDEX_URL + 'pyodide.js'");
    expect(src).toContain('importScripts(scriptUrl);');
    expect(src).toContain('loadPyodide({ indexURL: INDEX_URL })');
    const jsLoaderPart = src.split('py.runPython')[0];
    expect(jsLoaderPart).not.toContain('eval(');
    expect(jsLoaderPart).not.toContain('new Function');
    expect(jsLoaderPart).not.toContain('createObjectURL');

    // Execute the generated worker source inside a sandboxed VM to verify exact runtime calls.
    const importScriptsMock = vi.fn((url: string) => {
      if (url === `${expectedBase}pyodide.js`) {
        (context as { loadPyodide?: unknown }).loadPyodide = loadPyodideMock;
      }
    });
    const runPythonMock = vi.fn();
    const loadPyodideMock = vi.fn(async (_opts: { indexURL: string }) => ({
      runPython: runPythonMock,
      globals: { get: vi.fn() },
    }));
    const postMessageMock = vi.fn();
    const context: Record<string, unknown> = {
      WebAssembly: {},
      importScripts: importScriptsMock,
      postMessage: postMessageMock,
      onmessage: null,
    };
    vm.runInNewContext(src, context);
    await new Promise((r) => setTimeout(r, 0));

    expect(importScriptsMock).toHaveBeenCalledWith(`${expectedBase}pyodide.js`);
    expect(loadPyodideMock).toHaveBeenCalledWith({ indexURL: expectedBase });
    expect(runPythonMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith({ type: 'ready', indexURL: expectedBase });
  });

  it('catches importScripts failure inside the worker and emits init-error for fallback', async () => {
    const base = PYODIDE_CDN_URLS[0];
    const src = buildWorkerSource(base);
    const postMessageMock = vi.fn();
    const context: Record<string, unknown> = {
      WebAssembly: {},
      importScripts: vi.fn(() => {
        throw new Error('NetworkError: failed to load pyodide.js');
      }),
      postMessage: postMessageMock,
      onmessage: null,
    };
    vm.runInNewContext(src, context);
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
    const third = PYODIDE_CDN_URLS[2];
    const ordered = getPyodideCdnCandidates(third);
    expect(ordered[0]).toBe(third);
    expect(ordered).toHaveLength(PYODIDE_CDN_URLS.length);
  });
});

describe('pyodideRunner CDN fallback, expanded error logging, timeout, and retry', () => {
  let blobSources: string[] = [];
  let createdWorkers: FakeWorkerRecord[] = [];
  let workerBehavior: (record: FakeWorkerRecord, attemptIndex: number) => void;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetPythonRuntimeForTests();
    blobSources = [];
    createdWorkers = [];
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let blobCounter = 0;
    class FakeBlob {
      constructor(parts: BlobPart[]) {
        blobSources.push(parts.map(String).join(''));
      }
    }

    class FakeWorker {
      record: FakeWorkerRecord;
      constructor(_url: string) {
        const idx = createdWorkers.length;
        const scriptSource = blobSources[blobSources.length - 1] ?? '';
        const match = scriptSource.match(/const INDEX_URL = ("[^"]+")/);
        const indexURL = match ? (JSON.parse(match[1]) as string) : '';
        const record: FakeWorkerRecord = {
          indexURL,
          scriptSource,
          terminated: false,
          onmessage: null,
          onerror: null,
          postMessage: (msg) => {
            queueMicrotask(() => {
              record.onmessage?.({
                data: {
                  type: 'result',
                  id: msg.id,
                  raw: { output: '42\n', error: null, checks: [] },
                },
              } as MessageEvent);
            });
          },
          terminate: () => {
            record.terminated = true;
          },
        };
        this.record = record;
        createdWorkers.push(record);
        workerBehavior?.(record, idx);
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
      postMessage(msg: { id: number; code: string; stdin: string; samples: unknown[] }) {
        this.record.postMessage(msg);
      }
      terminate() {
        this.record.terminate();
      }
    }

    vi.stubGlobal('Blob', FakeBlob);
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('URL', {
      createObjectURL: () => `blob:fake-${++blobCounter}`,
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    __resetPythonRuntimeForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    errorSpy.mockRestore();
  });

  it('falls back automatically to secondary CDN when primary CDN fails and logs expanded error string', async () => {
    workerBehavior = (record, attemptIndex) => {
      queueMicrotask(() => {
        if (attemptIndex === 0) {
          record.onmessage?.({
            data: { type: 'init-error', message: `importScripts failed for ${PYODIDE_CDN_URLS[0]}pyodide.js` },
          } as MessageEvent);
        } else {
          record.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
        }
      });
    };

    const result = await executePython('print(42)');
    expect(result).toEqual({ success: true, output: '42\n' });
    expect(createdWorkers).toHaveLength(2);
    expect(createdWorkers[0].indexURL).toBe(PYODIDE_CDN_URLS[0]);
    expect(createdWorkers[0].terminated).toBe(true);
    expect(createdWorkers[1].indexURL).toBe(PYODIDE_CDN_URLS[1]);
    expect(getPythonRuntimeStatus()).toBe('ready');

    const logged = errorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(logged).toContain(`indexURL=${PYODIDE_CDN_URLS[0]}`);
    expect(logged).toContain(`reason=importScripts failed for ${PYODIDE_CDN_URLS[0]}pyodide.js`);
    expect(logged).toContain(`"indexURL":"${PYODIDE_CDN_URLS[0]}"`);
  });

  it('falls back on per-CDN timeout and throws PythonRuntimeError only after all CDNs fail', async () => {
    const statuses: PythonRuntimeStatus[] = [];
    const unsubscribe = subscribePythonRuntimeStatus((s) => statuses.push(s));

    // CDN 0 hangs (timeout), CDN 1 emits worker.onerror, CDN 2 emits init-error.
    workerBehavior = (record, attemptIndex) => {
      if (attemptIndex === 1) {
        queueMicrotask(() => {
          record.onerror?.({ message: 'CORS blocked' } as ErrorEvent);
        });
      } else if (attemptIndex === 2) {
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
    expect(logged).toContain(PYODIDE_CDN_URLS[0]);
    expect(logged).toContain(PYODIDE_CDN_URLS[1]);
    expect(logged).toContain(PYODIDE_CDN_URLS[2]);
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
