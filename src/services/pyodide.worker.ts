/// <reference lib="webworker" />
/**
 * Dedicated Pyodide Web Worker served from the application's real origin (never a `blob:` URL),
 * so `importScripts`, Emscripten `locateFile`, and `python_stdlib.zip` mounting run cleanly.
 *
 * Intentionally contains no ESM `import`/`export` statements so Vite bundles it as a classic
 * Web Worker where `importScripts` is natively supported in both dev and production builds.
 */

interface WorkerInitMessage {
  type: 'init';
  indexURL: string;
  harness: string;
}

interface WorkerRunMessage {
  type: 'run';
  id: number;
  code: string;
  stdin: string;
  samples: Array<{ expression: string; expected: string }>;
}

type IncomingWorkerMessage = WorkerInitMessage | WorkerRunMessage;

interface PyodideInstance {
  runPython: (code: string) => unknown;
  globals: {
    get: (name: string) => {
      (code: string, stdin: string, samplesJson: string): string;
      destroy: () => void;
    };
  };
}

type LoadPyodideFn = (options: { indexURL: string; stdLibURL?: string }) => Promise<PyodideInstance>;

let readyPromise: Promise<PyodideInstance> | null = null;

async function initializePyodide(indexURL: string, harness: string): Promise<PyodideInstance> {
  if (typeof WebAssembly !== 'object') {
    throw new Error('WebAssembly is not supported in this browser environment');
  }

  const normalized = indexURL.endsWith('/') ? indexURL : `${indexURL}/`;
  const scriptUrl = `${normalized}pyodide.js`;

  let loader: LoadPyodideFn | undefined;

  if (typeof importScripts === 'function') {
    try {
      importScripts(scriptUrl);
      loader = (globalThis as unknown as { loadPyodide?: LoadPyodideFn }).loadPyodide;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`importScripts failed for ${scriptUrl}: ${msg}`);
    }
  } else {
    const modUrl = `${normalized}pyodide.mjs`;
    const mod = (await import(/* @vite-ignore */ modUrl)) as { loadPyodide?: LoadPyodideFn };
    loader = mod.loadPyodide;
  }

  if (typeof loader !== 'function') {
    throw new Error(`loadPyodide is not defined after loading ${scriptUrl}`);
  }

  const stdLibURL = `${normalized}python_stdlib.zip`;
  const py = await loader({
    indexURL: normalized,
    stdLibURL,
  });
  py.runPython(harness);
  return py;
}

self.onmessage = async (event: MessageEvent<IncomingWorkerMessage>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    const normalized = msg.indexURL.endsWith('/') ? msg.indexURL : `${msg.indexURL}/`;
    readyPromise = initializePyodide(normalized, msg.harness);
    readyPromise.then(
      () => {
        self.postMessage({ type: 'ready', indexURL: normalized });
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        self.postMessage({ type: 'init-error', indexURL: normalized, message, stack });
      }
    );
    return;
  }

  if (msg.type === 'run') {
    try {
      if (!readyPromise) {
        throw new Error('Pyodide worker received run before init');
      }
      const py = await readyPromise;
      const run = py.globals.get('__quackly_run');
      const json = run(msg.code, msg.stdin, JSON.stringify(msg.samples));
      run.destroy();
      self.postMessage({ type: 'result', id: msg.id, raw: JSON.parse(json) });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      self.postMessage({
        type: 'result',
        id: msg.id,
        raw: { output: '', error: message, checks: [] },
      });
    }
  }
};

