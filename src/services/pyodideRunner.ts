/**
 * Deterministic Python execution for the Code Lab, in the student's own browser (Pyodide).
 *
 * The grader no longer "imagines" whether code works: it is run here and the real output,
 * exception and sample results are sent to the server as facts.
 *
 * Pyodide lives in a dedicated Web Worker so student code never touches the page (no DOM,
 * no app state, no auth tokens) and an infinite loop can be killed by terminating the worker.
 * Runs are serialized; a timed-out run tears the worker down and the next run starts fresh.
 */
import type { CodeExecutionReport, CustomLabTestCase, CustomLabTestRun, PythonRunResult, SampleCheck } from '../types';
import { isExecutionSuccess, parseSample, sampleMatches } from './execution/compare';

export { isPythonLanguage } from './execution/compare';

/**
 * Pyodide is loaded dynamically inside the Web Worker (no `pyodide` dependency in package.json).
 * Every script URL and `indexURL` is derived from this single version constant so assets never skew.
 */
export const PYODIDE_VERSION = '0.27.5';

/**
 * Ordered list of CORS + CORP-enabled Pyodide CDNs.
 * Note: Cloudflare cdnjs mirrors only a subset of files and returns HTTP 403 for `python_stdlib.zip`,
 * so fallback uses jsDelivr (Pyodide full dist -> jsDelivr npm) and UNPKG (Cloudflare-backed).
 */
export const PYODIDE_CDN_URLS: readonly string[] = [
  `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`,
  `https://cdn.jsdelivr.net/npm/pyodide@${PYODIDE_VERSION}/`,
  `https://unpkg.com/pyodide@${PYODIDE_VERSION}/`,
];

/** Per-CDN initialization timeout (~10 MB initial download, then browser-cached). */
export const PER_CDN_LOAD_TIMEOUT_MS = 20000;
/** Per run; anything longer is treated as an infinite loop. */
const RUN_TIMEOUT_MS = 5000;

export const PYTHON_RUNTIME_UNAVAILABLE = 'تعذر تشغيل بيئة بايثون في المتصفح. تأكد من اتصالك بالإنترنت وحاول مرة أخرى.';

export type PythonRuntimeStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface PyodideCdnFailure {
  indexURL: string;
  reason: string;
}

/** Thrown when Pyodide itself cannot start (offline, CDN blocked, WASM disabled); the code was never run. */
export class PythonRuntimeError extends Error {
  readonly failures?: PyodideCdnFailure[];

  constructor(message = PYTHON_RUNTIME_UNAVAILABLE, failures?: PyodideCdnFailure[]) {
    super(message);
    this.name = 'PythonRuntimeError';
    if (failures) this.failures = failures;
  }
}

/**
 * Runs student code with stdin wired to `input()`, captures stdout, reports the exception
 * as "Line N: Type: message" (student lines only), then evaluates "expr => expected" samples
 * that contain a function call against the program's namespace. Sample-side prints are discarded so they don't pollute
 * the program output.
 */
const PYTHON_HARNESS = String.raw`
import ast, builtins, io, json, sys, traceback

_MAX_OUT = 10000

def _describe(exc):
    if isinstance(exc, SyntaxError):
        return f"Line {exc.lineno}: SyntaxError: {exc.msg}"
    message = "".join(traceback.format_exception_only(type(exc), exc)).strip()
    line = None
    for frame in traceback.extract_tb(exc.__traceback__):
        if frame.filename == "<student>":
            line = frame.lineno
    return f"Line {line}: {message}" if line else message

def __quackly_run(code, stdin, samples_json):
    samples = json.loads(samples_json)
    out = io.StringIO()
    feed = io.StringIO(stdin)

    def _input(prompt=""):
        out.write(str(prompt))
        line = feed.readline()
        if not line:
            raise EOFError("EOF when reading a line")
        return line[:-1] if line.endswith("\n") else line

    namespace = {"__name__": "__main__", "__builtins__": builtins, "input": _input}
    saved = (sys.stdout, sys.stderr, sys.stdin)
    sys.stdout, sys.stderr, sys.stdin = out, io.StringIO(), feed
    error = None
    checks = []
    try:
        try:
            exec(compile(code, "<student>", "exec"), namespace)
        except SystemExit:
            pass
        except BaseException as exc:
            error = _describe(exc)
        output = out.getvalue()
        if error is None:
            sys.stdout = io.StringIO()
            for sample in samples:
                try:
                    tree = ast.parse(sample["expression"], mode="eval")
                except SyntaxError:
                    continue  # prose, not an executable expression
                if not any(isinstance(node, ast.Call) for node in ast.walk(tree)):
                    continue  # "5 => 25" describes stdin I/O, not a call to check
                compiled = compile(tree, "<sample>", "eval")
                check = {"expression": sample["expression"], "expected": sample["expected"]}
                try:
                    value = eval(compiled, namespace)
                    check["str"] = str(value)
                    check["repr"] = repr(value)
                except BaseException as exc:
                    check["error"] = _describe(exc)
                checks.append(check)
    finally:
        sys.stdout, sys.stderr, sys.stdin = saved
    if len(output) > _MAX_OUT:
        output = output[:_MAX_OUT] + "\n...(truncated)"
    return json.dumps({"output": output, "error": error, "checks": checks})
`;

/** Builds the isolated Web Worker script pinned to a single CDN `indexURL`. */
export function buildWorkerSource(indexURL: string): string {
  const normalized = indexURL.endsWith('/') ? indexURL : `${indexURL}/`;
  return `
const INDEX_URL = ${JSON.stringify(normalized)};
const FETCH_TIMEOUT_MS = ${PER_CDN_LOAD_TIMEOUT_MS};

async function init() {
  if (typeof WebAssembly !== 'object') {
    throw new Error('WebAssembly is not supported in this browser environment');
  }
  const scriptUrl = INDEX_URL + 'pyodide.js';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const fetchTimer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
  let response;
  try {
    response = await fetch(scriptUrl, {
      mode: 'cors',
      credentials: 'omit',
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    const detail = err && err.name === 'AbortError'
      ? 'Timed out after ' + FETCH_TIMEOUT_MS + 'ms'
      : String((err && err.message) || err);
    throw new Error('Failed to fetch ' + scriptUrl + ' (CORS/network): ' + detail);
  } finally {
    if (fetchTimer !== null) clearTimeout(fetchTimer);
  }
  if (!response.ok) {
    throw new Error('HTTP ' + response.status + ' ' + response.statusText + ' fetching ' + scriptUrl);
  }
  const scriptText = await response.text();
  const scriptBlobUrl = URL.createObjectURL(new Blob([scriptText], { type: 'text/javascript' }));
  try {
    importScripts(scriptBlobUrl);
  } catch {
    importScripts(scriptUrl);
  } finally {
    URL.revokeObjectURL(scriptBlobUrl);
  }
  if (typeof loadPyodide !== 'function') {
    throw new Error('loadPyodide is not defined after loading ' + scriptUrl);
  }
  const py = await loadPyodide({ indexURL: INDEX_URL });
  py.runPython(${JSON.stringify(PYTHON_HARNESS)});
  return py;
}

const ready = init();
ready.then(
  () => postMessage({ type: 'ready', indexURL: INDEX_URL }),
  (err) => postMessage({
    type: 'init-error',
    indexURL: INDEX_URL,
    message: String((err && err.message) || err),
    stack: err && err.stack ? String(err.stack) : undefined,
  })
);

onmessage = async (event) => {
  const { id, code, stdin, samples } = event.data;
  try {
    const py = await ready;
    const run = py.globals.get('__quackly_run');
    const json = run(code, stdin, JSON.stringify(samples));
    run.destroy();
    postMessage({ type: 'result', id, raw: JSON.parse(json) });
  } catch (err) {
    postMessage({ type: 'result', id, raw: { output: '', error: String((err && err.message) || err), checks: [] } });
  }
};
`;
}

export function getPyodideCdnCandidates(preferred?: string | null): string[] {
  if (!preferred || !PYODIDE_CDN_URLS.includes(preferred)) {
    return [...PYODIDE_CDN_URLS];
  }
  return [preferred, ...PYODIDE_CDN_URLS.filter((u) => u !== preferred)];
}

interface RawCheck {
  expression: string;
  expected: string;
  str?: string;
  repr?: string;
  error?: string;
}

interface RawRun {
  output: string;
  error: string | null;
  checks: RawCheck[];
  timedOut?: boolean;
}

interface Runtime {
  worker: Worker | null;
  ready: Promise<void>;
  pending: Map<number, (raw: RawRun) => void>;
  cancelled: boolean;
}

let runtime: Runtime | null = null;
let preferredCdnUrl: string | null = null;
let runtimeStatus: PythonRuntimeStatus = 'idle';
const statusListeners = new Set<(status: PythonRuntimeStatus) => void>();
let nextRunId = 0;
/** Serializes runs so a timeout only ever kills the run that caused it. */
let queue: Promise<unknown> = Promise.resolve();

function setRuntimeStatus(next: PythonRuntimeStatus): void {
  if (runtimeStatus === next) return;
  runtimeStatus = next;
  for (const listener of statusListeners) {
    try {
      listener(next);
    } catch (err) {
      console.error('[pyodide] Status listener threw:', err);
    }
  }
}

export function getPythonRuntimeStatus(): PythonRuntimeStatus {
  return runtimeStatus;
}

export function subscribePythonRuntimeStatus(listener: (status: PythonRuntimeStatus) => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function stopRuntime(nextStatus: PythonRuntimeStatus = 'idle'): void {
  if (runtime) {
    runtime.cancelled = true;
    for (const resolve of runtime.pending.values()) {
      resolve({ output: '', error: 'Python runtime stopped', checks: [] });
    }
    runtime.pending.clear();
    runtime.worker?.terminate();
    runtime.worker = null;
    runtime = null;
  }
  setRuntimeStatus(nextStatus);
}

function logCdnFailure(indexURL: string, reason: string, extra?: unknown): void {
  console.error('[pyodide] Runtime initialization failed:', {
    indexURL,
    version: PYODIDE_VERSION,
    reason,
    crossOriginIsolated: typeof globalThis !== 'undefined' ? (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated : undefined,
    sharedArrayBufferAvailable: typeof SharedArrayBuffer !== 'undefined',
    webAssemblySupported: typeof WebAssembly === 'object',
    ...(extra !== undefined ? { detail: extra } : {}),
  });
}

function tryStartFromCdn(
  indexURL: string,
  rt: Runtime,
  pending: Map<number, (raw: RawRun) => void>
): Promise<Worker> {
  return new Promise<Worker>((resolve, reject) => {
    if (rt.cancelled) {
      reject(new Error('Initialization cancelled'));
      return;
    }

    let worker: Worker;
    let url: string | null = null;
    try {
      url = URL.createObjectURL(new Blob([buildWorkerSource(indexURL)], { type: 'text/javascript' }));
      worker = new Worker(url);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      logCdnFailure(indexURL, `Failed to construct Web Worker: ${reason}`, err);
      reject(new Error(reason));
      return;
    } finally {
      if (url) URL.revokeObjectURL(url);
    }

    rt.worker = worker;
    let settled = false;

    const cleanupFailure = (reason: string, extra?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      logCdnFailure(indexURL, reason, extra);
      worker.terminate();
      if (rt.worker === worker) rt.worker = null;
      reject(new Error(reason));
    };

    const timer = setTimeout(() => {
      cleanupFailure(`Timed out after ${PER_CDN_LOAD_TIMEOUT_MS}ms while initializing Pyodide`);
    }, PER_CDN_LOAD_TIMEOUT_MS);

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data;
      if (data?.type === 'ready') {
        if (settled || rt.cancelled) {
          clearTimeout(timer);
          worker.terminate();
          if (!settled) reject(new Error('Initialization cancelled'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(worker);
      } else if (data?.type === 'init-error') {
        cleanupFailure(data.message || 'Worker init-error', data.stack);
      } else if (data?.type === 'result') {
        pending.get(data.id)?.(data.raw as RawRun);
        pending.delete(data.id);
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      const msg = event?.message || (event?.error instanceof Error ? event.error.message : 'Unknown worker error');
      if (!settled) {
        cleanupFailure(`Worker error: ${msg}`, event?.error ?? event);
        return;
      }
      console.error('[pyodide] Worker runtime error after initialization:', msg, event?.error ?? event);
      for (const [id, resolveRun] of pending.entries()) {
        resolveRun({ output: '', error: msg, checks: [] });
        pending.delete(id);
      }
      if (runtime === rt) stopRuntime('error');
    };
  });
}

function startRuntime(): Runtime {
  if (runtime && !runtime.cancelled) return runtime;

  const pending = new Map<number, (raw: RawRun) => void>();
  const started: Runtime = {
    worker: null,
    ready: Promise.resolve(),
    pending,
    cancelled: false,
  };
  runtime = started;
  setRuntimeStatus('loading');

  started.ready = (async () => {
    const candidates = getPyodideCdnCandidates(preferredCdnUrl);
    const failures: PyodideCdnFailure[] = [];

    for (const indexURL of candidates) {
      if (started.cancelled) {
        throw new PythonRuntimeError(PYTHON_RUNTIME_UNAVAILABLE, failures);
      }
      try {
        const worker = await tryStartFromCdn(indexURL, started, pending);
        if (started.cancelled) {
          worker.terminate();
          throw new PythonRuntimeError(PYTHON_RUNTIME_UNAVAILABLE, failures);
        }
        started.worker = worker;
        preferredCdnUrl = indexURL;
        setRuntimeStatus('ready');
        return;
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        failures.push({ indexURL, reason });
      }
    }

    console.error('[pyodide] All Pyodide CDNs failed to initialize:', {
      version: PYODIDE_VERSION,
      failures,
    });
    if (runtime === started) {
      started.worker?.terminate();
      started.worker = null;
      runtime = null;
      setRuntimeStatus('error');
    }
    throw new PythonRuntimeError(PYTHON_RUNTIME_UNAVAILABLE, failures);
  })();

  return started;
}

/** One isolated run. Rejects only with PythonRuntimeError; code errors come back in the result. */
function runRaw(code: string, stdin: string, samples: Array<{ expression: string; expected: string }>): Promise<RawRun> {
  const job = queue.then(async (): Promise<RawRun> => {
    const rt = startRuntime();
    await rt.ready;
    if (!rt.worker || rt.cancelled) {
      throw new PythonRuntimeError();
    }
    const id = nextRunId++;
    return new Promise<RawRun>((resolve) => {
      const timer = setTimeout(() => {
        rt.pending.delete(id);
        stopRuntime('idle'); // the only way to stop a runaway loop
        resolve({ output: '', error: null, checks: [], timedOut: true });
      }, RUN_TIMEOUT_MS);
      rt.pending.set(id, (raw) => {
        clearTimeout(timer);
        resolve(raw);
      });
      rt.worker!.postMessage({ id, code, stdin, samples });
    });
  });
  queue = job.catch(() => undefined);
  return job;
}

const timeoutMessage = `Timeout: execution exceeded ${RUN_TIMEOUT_MS / 1000}s (possible infinite loop)`;

/** Loads the runtime ahead of time (e.g. when the Code Lab opens) so the first check is fast. */
export function preloadPython(): void {
  startRuntime().ready.catch(() => undefined);
}

/** Tears down any failed/stale runtime and retries initialization across all CDNs. */
export async function retryPythonRuntime(): Promise<void> {
  preferredCdnUrl = null;
  stopRuntime('idle');
  await startRuntime().ready;
}

/** Runs `code` once; `inputs` are fed line by line to input(). */
export async function executePython(code: string, inputs: string[] = []): Promise<PythonRunResult> {
  const raw = await runRaw(code, inputs.join('\n'), []);
  if (raw.timedOut) return { success: false, output: '', error: timeoutMessage, timedOut: true };
  return raw.error ? { success: false, output: raw.output, error: raw.error } : { success: true, output: raw.output };
}

/** Builder / Bug-Hunter: run the submission and check every executable "expr => expected" sample. */
export async function runSubmission(code: string, sampleIO: string[] = []): Promise<CodeExecutionReport> {
  const samples = sampleIO.map(parseSample).filter((s): s is { expression: string; expected: string } => s !== null);
  const raw = await runRaw(code, '', samples);

  const sampleChecks: SampleCheck[] = raw.checks.map((c) =>
    c.error !== undefined
      ? { expression: c.expression, expected: c.expected, actual: '', passed: false, error: c.error }
      : {
          expression: c.expression,
          expected: c.expected,
          actual: c.str ?? '',
          passed: sampleMatches(c.str ?? '', c.repr ?? '', c.expected),
        }
  );
  const report = {
    actualOutput: raw.output,
    consoleErrors: raw.timedOut ? timeoutMessage : raw.error ?? '',
    timedOut: !!raw.timedOut,
    sampleChecks,
  };
  return { ...report, executionSuccess: isExecutionSuccess(report, sampleChecks) };
}

/** Custom Lab: run the code once per test case with that case's input on stdin. */
export async function runTestCases(code: string, testCases: CustomLabTestCase[]): Promise<CustomLabTestRun[]> {
  const runs: CustomLabTestRun[] = [];
  for (const [testIndex, tc] of testCases.entries()) {
    const raw = await runRaw(code, tc.input, []);
    runs.push(
      raw.timedOut
        ? { testIndex, actualOutput: '', error: timeoutMessage, timedOut: true }
        : { testIndex, actualOutput: raw.output, ...(raw.error ? { error: raw.error } : {}) }
    );
  }
  return runs;
}

/** Test-only reset hook to ensure clean module state between unit tests. */
export function __resetPythonRuntimeForTests(): void {
  preferredCdnUrl = null;
  stopRuntime('idle');
  nextRunId = 0;
  queue = Promise.resolve();
}
