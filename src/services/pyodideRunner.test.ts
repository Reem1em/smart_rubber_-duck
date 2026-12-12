import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetPythonRuntimeForTests,
  executePython,
  getPyodideCdnCandidates,
  getPythonRuntimeStatus,
  type LoadPyodideGlobalFn,
  PER_CDN_LOAD_TIMEOUT_MS,
  PYODIDE_CDN_URLS,
  PYODIDE_VERSION,
  type PyodideGlobal,
  PYTHON_HARNESS,
  PYTHON_RUNTIME_UNAVAILABLE,
  PythonRuntimeError,
  type PythonRuntimeStatus,
  retryPythonRuntime,
  RUN_TIMEOUT_MS,
  runSubmission,
  serializeError,
  subscribePythonRuntimeStatus,
} from './pyodideRunner';

interface FakeScriptElement {
  src: string;
  async: boolean;
  crossOrigin: string;
  attributes: Record<string, string>;
  onload: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  parentNode: { removeChild: (node: FakeScriptElement) => void } | null;
  setAttribute: (name: string, value: string) => void;
}

describe('pyodideRunner main-thread configuration & error serialization', () => {
  it('targets Pyodide 0.26.4 across jsDelivr and UNPKG without Web Worker or blob URLs', () => {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declaredPyodide = pkg.dependencies?.pyodide ?? pkg.devDependencies?.pyodide;
    if (declaredPyodide) {
      expect(declaredPyodide.replace(/^[\^~]/, '')).toBe(PYODIDE_VERSION);
    }

    expect(PYODIDE_VERSION).toBe('0.26.4');
    expect(PYODIDE_CDN_URLS[0]).toBe('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/');
    expect(PYODIDE_CDN_URLS[1]).toBe('https://unpkg.com/pyodide@0.26.4/');
    for (const url of PYODIDE_CDN_URLS) {
      expect(url.startsWith('https://')).toBe(true);
      expect(url.endsWith('/')).toBe(true);
      expect(url).toContain(PYODIDE_VERSION);
      expect(url).not.toContain('cdnjs.cloudflare.com');
    }

    const runnerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/pyodideRunner.ts'), 'utf8');
    expect(runnerSrc).not.toContain('new Worker(');
    expect(runnerSrc).not.toContain('createObjectURL');
    expect(runnerSrc).toContain('setStdout');
    expect(runnerSrc).toContain('setStderr');
    expect(runnerSrc).toContain('runPythonAsync');
  });

  it('serializes Error, plain objects, and DOM events without [object Object]', () => {
    expect(serializeError(new Error('boom'))).toBe('boom');
    expect(serializeError({ code: 500, detail: 'bad gateway' })).toBe('{"code":500,"detail":"bad gateway"}');
    expect(serializeError({ type: 'error', target: { src: 'https://cdn.example/pyodide.js' } })).toBe(
      'Script/DOM event "error" (https://cdn.example/pyodide.js)'
    );
    expect(serializeError({ message: 'Script failed' })).toBe('Script failed');
  });

  it('orders preferred working CDN first when supplied', () => {
    const second = PYODIDE_CDN_URLS[1];
    const ordered = getPyodideCdnCandidates(second);
    expect(ordered[0]).toBe(second);
    expect(ordered).toHaveLength(PYODIDE_CDN_URLS.length);
  });
});

describe('pyodideRunner <script> injection, stdout/stderr capture, fallback, timeout, and retry', () => {
  let scripts: FakeScriptElement[] = [];
  let scriptBehavior: (script: FakeScriptElement, attemptIndex: number) => void;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let fakeWindow: { loadPyodide?: LoadPyodideGlobalFn };

  function setupMockPyodide(opts?: {
    stdoutOutput?: string;
    stderrOutput?: string;
    harnessResult?: { error: string | null; checks: unknown[] };
    hangRun?: boolean;
  }): {
    loadPyodideMock: ReturnType<typeof vi.fn>;
    pyodideInstance: PyodideGlobal;
  } {
    let stdoutHandler: ((text: string) => void) | undefined;
    let stderrHandler: ((text: string) => void) | undefined;

    const pyodideInstance: PyodideGlobal = {
      setStdout: vi.fn((options?: { batched?: (text: string) => void }) => {
        stdoutHandler = options?.batched;
      }),
      setStderr: vi.fn((options?: { batched?: (text: string) => void }) => {
        stderrHandler = options?.batched;
      }),
      runPythonAsync: vi.fn(async (code: string) => {
        if (code === PYTHON_HARNESS) return undefined;
        if (opts?.hangRun) {
          return await new Promise(() => undefined);
        }
        if (opts?.stdoutOutput) {
          for (const line of opts.stdoutOutput.split('\n')) {
            stdoutHandler?.(line);
          }
        }
        if (opts?.stderrOutput) {
          for (const line of opts.stderrOutput.split('\n')) {
            stderrHandler?.(line);
          }
        }
        return JSON.stringify(opts?.harnessResult ?? { error: null, checks: [] });
      }),
      globals: {
        set: vi.fn(),
        delete: vi.fn(),
      },
    };

    const loadPyodideMock = vi.fn(async () => pyodideInstance);
    return { loadPyodideMock, pyodideInstance };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    scripts = [];
    fakeWindow = {};
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const head = {
      appendChild: (node: FakeScriptElement) => {
        node.parentNode = {
          removeChild: (child) => {
            const idx = scripts.indexOf(child);
            if (idx >= 0) scripts.splice(idx, 1);
            child.parentNode = null;
          },
        };
        const attemptIndex = scripts.length;
        scripts.push(node);
        scriptBehavior?.(node, attemptIndex);
      },
    };

    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', {
      head,
      querySelectorAll: () => [...scripts],
      createElement: () => {
        const el: FakeScriptElement = {
          src: '',
          async: false,
          crossOrigin: '',
          attributes: {},
          onload: null,
          onerror: null,
          parentNode: null,
          setAttribute: (name: string, value: string) => {
            el.attributes[name] = value;
          },
        };
        return el;
      },
    });

    __resetPythonRuntimeForTests();
  });

  afterEach(() => {
    __resetPythonRuntimeForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    errorSpy.mockRestore();
  });

  it('injects <script>, calls window.loadPyodide({ indexURL }), captures stdout, and evaluates samples', async () => {
    const { loadPyodideMock, pyodideInstance } = setupMockPyodide({
      stdoutOutput: '42',
      harnessResult: {
        error: null,
        checks: [{ expression: 'double(21)', expected: '42', str: '42', repr: '42' }],
      },
    });

    scriptBehavior = (script) => {
      queueMicrotask(() => {
        fakeWindow.loadPyodide = loadPyodideMock as unknown as LoadPyodideGlobalFn;
        script.onload?.();
      });
    };

    const report = await runSubmission('print(42)', ['double(21) => 42']);

    expect(scripts).toHaveLength(1);
    expect(scripts[0].src).toBe('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js');
    expect(scripts[0].crossOrigin).toBe('anonymous');
    expect(loadPyodideMock).toHaveBeenCalledWith({
      indexURL: 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/',
    });
    expect(pyodideInstance.setStdout).toHaveBeenCalled();
    expect(pyodideInstance.setStderr).toHaveBeenCalled();
    expect(pyodideInstance.runPythonAsync).toHaveBeenCalledWith(PYTHON_HARNESS);
    expect(report).toEqual({
      actualOutput: '42',
      consoleErrors: '',
      timedOut: false,
      sampleChecks: [{ expression: 'double(21)', expected: '42', actual: '42', passed: true }],
      executionSuccess: true,
    });
    expect(getPythonRuntimeStatus()).toBe('ready');
  });

  it('falls back to unpkg when jsDelivr script fails and logs serialized reason without [object Object]', async () => {
    const { loadPyodideMock } = setupMockPyodide({ stdoutOutput: 'hello' });
    const attemptedSrcs: string[] = [];

    scriptBehavior = (script, attemptIndex) => {
      attemptedSrcs.push(script.src);
      queueMicrotask(() => {
        if (attemptIndex === 0) {
          // Simulate browser DOM Error/Event object on <script onerror>
          script.onerror?.({ type: 'error', target: { src: script.src } });
        } else {
          fakeWindow.loadPyodide = loadPyodideMock as unknown as LoadPyodideGlobalFn;
          script.onload?.();
        }
      });
    };

    const res = await executePython('print("hello")');
    expect(res).toEqual({ success: true, output: 'hello' });
    expect(attemptedSrcs).toEqual([
      'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js',
      'https://unpkg.com/pyodide@0.26.4/pyodide.js',
    ]);
    expect(loadPyodideMock).toHaveBeenCalledWith({
      indexURL: 'https://unpkg.com/pyodide@0.26.4/',
    });

    const logged = errorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(logged).not.toContain('[object Object]');
    expect(logged).toContain('indexURL=https://cdn.jsdelivr.net/pyodide/v0.26.4/full/');
    expect(logged).toContain('Script/DOM event "error"');
  });

  it('enforces safety timeout guard on runPythonAsync', async () => {
    const { loadPyodideMock } = setupMockPyodide({ hangRun: true });
    scriptBehavior = (script) => {
      queueMicrotask(() => {
        fakeWindow.loadPyodide = loadPyodideMock as unknown as LoadPyodideGlobalFn;
        script.onload?.();
      });
    };

    const runPromise = executePython('await asyncio.sleep(999)');
    await vi.advanceTimersByTimeAsync(RUN_TIMEOUT_MS + 10);
    const res = await runPromise;

    expect(res.success).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.error).toContain('Timeout');
  });

  it('falls back across all CDNs on timeout/error and recovers via retryPythonRuntime', async () => {
    const statuses: PythonRuntimeStatus[] = [];
    const unsubscribe = subscribePythonRuntimeStatus((s) => statuses.push(s));

    let shouldFail = true;
    const { loadPyodideMock } = setupMockPyodide({ stdoutOutput: 'recovered' });

    scriptBehavior = (script, attemptIndex) => {
      if (shouldFail) {
        if (attemptIndex === 0) {
          // Hang CDN #1 to exercise script load timeout fallback
          return;
        }
        queueMicrotask(() => {
          script.onerror?.({ message: `Blocked ${script.src}` });
        });
        return;
      }
      queueMicrotask(() => {
        fakeWindow.loadPyodide = loadPyodideMock as unknown as LoadPyodideGlobalFn;
        script.onload?.();
      });
    };

    const failedRun = executePython('print(1)').catch((err) => err);
    await vi.advanceTimersByTimeAsync(PER_CDN_LOAD_TIMEOUT_MS + 10);
    const err = await failedRun;
    unsubscribe();

    expect(err).toBeInstanceOf(PythonRuntimeError);
    expect((err as PythonRuntimeError).message).toBe(PYTHON_RUNTIME_UNAVAILABLE);
    expect((err as PythonRuntimeError).failures).toHaveLength(PYODIDE_CDN_URLS.length);
    expect(statuses).toEqual(['loading', 'error']);
    expect(getPythonRuntimeStatus()).toBe('error');

    shouldFail = false;
    await retryPythonRuntime();
    expect(getPythonRuntimeStatus()).toBe('ready');

    const res = await executePython('print("recovered")');
    expect(res).toEqual({ success: true, output: 'recovered' });
  });
});
