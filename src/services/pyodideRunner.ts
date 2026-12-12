/**
 * Deterministic Python execution for the Code Lab, in the student's own browser (Pyodide).
 *
 * The grader no longer "imagines" whether code works: it is run here and the real output,
 * exception and sample results are sent to the server as facts.
 *
 * Pyodide 0.26.4 is loaded directly on the main thread via standard `<script>` injection
 * (with automatic CDN fallback) so Emscripten mounts `python_stdlib.zip` and `pyodide.asm.wasm`
 * cleanly on the page origin without Web Worker / `blob:` isolation issues.
 */
import type { CodeExecutionReport, CustomLabTestCase, CustomLabTestRun, PythonRunResult, SampleCheck } from '../types';
import { isExecutionSuccess, parseSample, sampleMatches } from './execution/compare';

export { isPythonLanguage } from './execution/compare';

export const PYODIDE_VERSION = '0.26.4';

/**
 * Ordered list of CORS + CORP-enabled Pyodide 0.26.4 CDNs.
 * Note: Cloudflare cdnjs returns HTTP 403 for `python_stdlib.zip`, so fallback uses
 * jsDelivr full dist, UNPKG (Cloudflare-backed), and jsDelivr npm.
 */
export const PYODIDE_CDN_URLS: readonly string[] = [
  `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`,
  `https://unpkg.com/pyodide@${PYODIDE_VERSION}/`,
  `https://cdn.jsdelivr.net/npm/pyodide@${PYODIDE_VERSION}/`,
];

/** Per-CDN initialization timeout (~10 MB initial download, then browser-cached). */
export const PER_CDN_LOAD_TIMEOUT_MS = 20000;
/** Per run safety timeout guard. */
export const RUN_TIMEOUT_MS = 5000;

const MAX_STDOUT_CHARS = 10000;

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

export interface PyodideGlobal {
  setStdout: (options?: { batched?: (text: string) => void }) => void;
  setStderr: (options?: { batched?: (text: string) => void }) => void;
  runPythonAsync: (code: string) => Promise<unknown>;
  globals: {
    set: (name: string, value: unknown) => void;
    delete?: (name: string) => void;
  };
}

export type LoadPyodideGlobalFn = (options: { indexURL: string; stdLibURL?: string }) => Promise<PyodideGlobal>;

declare global {
  interface Window {
    loadPyodide?: LoadPyodideGlobalFn;
  }
}

/**
 * Safely serializes arbitrary thrown values / DOM events so logs never collapse to `[object Object]`.
 */
export function serializeError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const maybeObj = err as { message?: unknown; type?: unknown; target?: { src?: unknown } };
    if (typeof maybeObj.message === 'string' && maybeObj.message) return maybeObj.message;
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') return json;
    } catch {
      // ignore circular / non-serializable values
    }
    if (typeof maybeObj.type === 'string') {
      const src = typeof maybeObj.target?.src === 'string' ? ` (${maybeObj.target.src})` : '';
      return `Script/DOM event "${maybeObj.type}"${src}`;
    }
  }
  return String(err);
}

/**
 * Runs student code with stdin wired to `input()`, writes stdout through Pyodide's stream
 * (captured by `pyodide.setStdout` / `pyodide.setStderr`), reports exceptions as
 * "Line N: Type: message" (student lines only), then evaluates "expr => expected" samples
 * against the program's namespace. Sample-side prints are silenced so they don't pollute stdout.
 */
export const PYTHON_HARNESS = String.raw`
import ast, builtins, io, json, sys, traceback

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
    feed = io.StringIO(stdin)

    def _input(prompt=""):
        sys.stdout.write(str(prompt))
        sys.stdout.flush()
        line = feed.readline()
        if not line:
            raise EOFError("EOF when reading a line")
        return line[:-1] if line.endswith("\n") else line

    namespace = {"__name__": "__main__", "__builtins__": builtins, "input": _input}
    saved = (sys.stdout, sys.stdin)
    sys.stdin = feed
    error = None
    checks = []
    try:
        try:
            exec(compile(code, "<student>", "exec"), namespace)
        except SystemExit:
            pass
        except BaseException as exc:
            error = _describe(exc)
        finally:
            try:
                sys.stdout.flush()
            except Exception:
                pass
        if error is None and samples:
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
        sys.stdout, sys.stdin = saved
    return json.dumps({"error": error, "checks": checks})
`;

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
  pyodide: PyodideGlobal | null;
  ready: Promise<void>;
  cancelled: boolean;
}

let runtime: Runtime | null = null;
let preferredCdnUrl: string | null = null;
let loadedScriptCdn: string | null = null;
let runtimeStatus: PythonRuntimeStatus = 'idle';
const statusListeners = new Set<(status: PythonRuntimeStatus) => void>();
/** Serializes runs so stdout/stderr capture and globals never collide across concurrent checks. */
let queue: Promise<unknown> = Promise.resolve();

function setRuntimeStatus(next: PythonRuntimeStatus): void {
  if (runtimeStatus === next) return;
  runtimeStatus = next;
  for (const listener of statusListeners) {
    try {
      listener(next);
    } catch (err) {
      console.error(`[pyodide] Status listener threw: ${serializeError(err)}`);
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

function removeInjectedScripts(): void {
  if (typeof document === 'undefined') return;
  const existing = document.querySelectorAll('script[data-pyodide-cdn]');
  existing.forEach((node) => node.parentNode?.removeChild(node));
}

function stopRuntime(nextStatus: PythonRuntimeStatus = 'idle'): void {
  if (runtime) {
    runtime.cancelled = true;
    runtime.pyodide = null;
    runtime = null;
  }
  setRuntimeStatus(nextStatus);
}

function logCdnFailure(indexURL: string, reason: string, extra?: unknown): void {
  const payload = {
    indexURL,
    version: PYODIDE_VERSION,
    reason,
    crossOriginIsolated:
      typeof globalThis !== 'undefined' ? (globalThis as { crossOriginIsolated?: unknown }).crossOriginIsolated : undefined,
    webAssemblySupported: typeof WebAssembly === 'object',
    ...(extra !== undefined ? { detail: serializeError(extra) } : {}),
  };
  console.error(`[pyodide] Runtime initialization failed (indexURL=${indexURL}, reason=${reason}): ${JSON.stringify(payload)}`);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function injectPyodideScript(indexURL: string): Promise<LoadPyodideGlobalFn> {
  const win = typeof window !== 'undefined' ? window : (globalThis as unknown as Window);
  if (loadedScriptCdn === indexURL && typeof win.loadPyodide === 'function') {
    return Promise.resolve(win.loadPyodide);
  }

  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error('DOM document is unavailable for loading Pyodide script'));
  }

  removeInjectedScripts();
  if (loadedScriptCdn && loadedScriptCdn !== indexURL) {
    try {
      delete win.loadPyodide;
    } catch {
      win.loadPyodide = undefined;
    }
    loadedScriptCdn = null;
  }

  const scriptUrl = `${indexURL}pyodide.js`;
  return new Promise<LoadPyodideGlobalFn>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.setAttribute('data-pyodide-cdn', indexURL);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      script.parentNode?.removeChild(script);
      reject(new Error(`Timed out after ${PER_CDN_LOAD_TIMEOUT_MS}ms loading ${scriptUrl}`));
    }, PER_CDN_LOAD_TIMEOUT_MS);

    script.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof win.loadPyodide !== 'function') {
        reject(new Error(`window.loadPyodide is not defined after loading ${scriptUrl}`));
        return;
      }
      loadedScriptCdn = indexURL;
      resolve(win.loadPyodide);
    };

    script.onerror = (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.parentNode?.removeChild(script);
      reject(new Error(`Failed to load ${scriptUrl}: ${serializeError(ev)}`));
    };

    document.head.appendChild(script);
  });
}

async function tryStartFromCdn(indexURL: string, rt: Runtime): Promise<PyodideGlobal> {
  if (rt.cancelled) {
    throw new Error('Initialization cancelled');
  }
  if (typeof WebAssembly !== 'object') {
    throw new Error('WebAssembly is not supported in this browser environment');
  }

  const normalized = indexURL.endsWith('/') ? indexURL : `${indexURL}/`;
  try {
    const loadPyodideFn = await injectPyodideScript(normalized);
    if (rt.cancelled) throw new Error('Initialization cancelled');

    const py = await withTimeout(
      loadPyodideFn({ indexURL: normalized }),
      PER_CDN_LOAD_TIMEOUT_MS,
      `Timed out after ${PER_CDN_LOAD_TIMEOUT_MS}ms initializing Pyodide from ${normalized}`
    );
    if (rt.cancelled) throw new Error('Initialization cancelled');

    await py.runPythonAsync(PYTHON_HARNESS);
    return py;
  } catch (err: unknown) {
    const reason = serializeError(err);
    logCdnFailure(normalized, reason, err);
    throw new Error(reason);
  }
}

function startRuntime(): Runtime {
  if (runtime && !runtime.cancelled) return runtime;

  const started: Runtime = {
    pyodide: null,
    ready: Promise.resolve(),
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
        const py = await tryStartFromCdn(indexURL, started);
        if (started.cancelled) {
          throw new PythonRuntimeError(PYTHON_RUNTIME_UNAVAILABLE, failures);
        }
        started.pyodide = py;
        preferredCdnUrl = indexURL;
        setRuntimeStatus('ready');
        return;
      } catch (err: unknown) {
        failures.push({ indexURL, reason: serializeError(err) });
      }
    }

    const failureSummary = failures.map((f) => `${f.indexURL} => ${f.reason}`).join('; ');
    console.error(
      `[pyodide] All Pyodide CDNs failed to initialize (version=${PYODIDE_VERSION}): ${failureSummary} | details=${JSON.stringify({
        version: PYODIDE_VERSION,
        failures,
      })}`
    );
    if (runtime === started) {
      started.pyodide = null;
      runtime = null;
      setRuntimeStatus('error');
    }
    throw new PythonRuntimeError(PYTHON_RUNTIME_UNAVAILABLE, failures);
  })();

  return started;
}

/** One isolated run on the main-thread Pyodide runtime with stdout/stderr capture and timeout guard. */
function runRaw(code: string, stdin: string, samples: Array<{ expression: string; expected: string }>): Promise<RawRun> {
  const job = queue.then(async (): Promise<RawRun> => {
    const rt = startRuntime();
    await rt.ready;
    const py = rt.pyodide;
    if (!py || rt.cancelled) {
      throw new PythonRuntimeError();
    }

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    py.setStdout({ batched: (msg) => stdoutLines.push(msg) });
    py.setStderr({ batched: (msg) => stderrLines.push(msg) });
    py.globals.set('__quackly_code', code);
    py.globals.set('__quackly_stdin', stdin);
    py.globals.set('__quackly_samples', JSON.stringify(samples));

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const execPromise = py.runPythonAsync('__quackly_run(__quackly_code, __quackly_stdin, __quackly_samples)');
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('__QUACKLY_TIMEOUT__')), RUN_TIMEOUT_MS);
      });
      const json = String(await Promise.race([execPromise, timeoutPromise]));
      const parsed = JSON.parse(json) as { error: string | null; checks: RawCheck[] };

      let output = stdoutLines.join('\n');
      if (output.length > MAX_STDOUT_CHARS) {
        output = `${output.slice(0, MAX_STDOUT_CHARS)}\n...(truncated)`;
      }
      const stderrText = stderrLines.join('\n').trim();
      const error = parsed.error ?? (stderrText || null);
      return { output, error, checks: parsed.checks ?? [] };
    } catch (err: unknown) {
      const msg = serializeError(err);
      if (msg === '__QUACKLY_TIMEOUT__') {
        return { output: '', error: null, checks: [], timedOut: true };
      }
      return { output: stdoutLines.join('\n'), error: msg, checks: [] };
    } finally {
      if (timer !== null) clearTimeout(timer);
      try {
        py.setStdout();
        py.setStderr();
        py.globals.delete?.('__quackly_code');
        py.globals.delete?.('__quackly_stdin');
        py.globals.delete?.('__quackly_samples');
      } catch {
        // ignore cleanup errors if runtime was reset
      }
    }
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
  loadedScriptCdn = null;
  removeInjectedScripts();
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
  loadedScriptCdn = null;
  removeInjectedScripts();
  stopRuntime('idle');
  queue = Promise.resolve();
}
