// Emulator worker — runs Inferno/QEMU in WebAssembly
import { buildBootArgs, probeArgs } from './config.js';

let runtime, started = false;
let storageWorker;

const send = (type, fields = {}) => postMessage({ ...fields, type });
const fail = error => send('error', { message: error?.message || String(error) });

self.addEventListener('unhandledrejection', event => {
  event.preventDefault();
  fail(event.reason);
});

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start') {
      if (started) throw new Error('Session already started');
      started = true;

      if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
        throw new Error('SharedArrayBuffer unavailable in Worker');
      }

      const { default: createInferno } = await import('./runtime/inferno.mjs');

      let probe = null;
      if (data.mode === 'probe') {
        const response = await fetch(
          new URL(data.config.swap ? './runtime/probe-paged.elf' : './runtime/probe.elf', import.meta.url)
        );
        if (!response.ok) throw new Error('ARM64 probe missing: HTTP ' + response.status);
        probe = new Uint8Array(await response.arrayBuffer());
      }

      const args = probe ? probeArgs(data.config.swap) : buildBootArgs(data.config, data.files);
      send('arguments', { args });

      // Prepare input files from raw ArrayBuffers (zero-copy transferred)
      let inputFiles = [];
      if (!probe && data.files) {
        inputFiles = Object.entries(data.files).map(([name, f]) => {
          // f is { data: ArrayBuffer, name: string, size: number }
          const u8 = new Uint8Array(f.data);
          return new File([u8], name, { type: 'application/octet-stream' });
        });
      }

      runtime = await createInferno({
        noInitialRun: true,
        mainScriptUrlOrBlob: new URL('./runtime/inferno.mjs', import.meta.url).href,
        locateFile: path => new URL('./runtime/' + path, import.meta.url).href,
        print: text => send('serial', { text: String(text) + '\n' }),
        printErr: text => send('serial', { text: String(text) + '\n', stderr: true }),
        onAbort: reason => fail(new Error('WASM abort: ' + reason)),
        onExit: code => {
          if (storageWorker) storageWorker.terminate();
          send('exit', { code });
        },
        preRun: [module => {
          const FS = module.FS;
          FS.mkdir('/input');
          if (probe) {
            FS.writeFile('/probe.elf', probe);
          } else if (inputFiles.length > 0) {
            FS.mount(module.WORKERFS, { files: inputFiles }, '/input');
          }
        }],
      });

      // Set up RAM swap if enabled
      if (data.config.swap && !probe) {
        runtime._web_swap_prepare();
        storageWorker = new Worker(new URL('./swap-storage-worker.js', import.meta.url), { type: 'module' });

        await new Promise((resolve, reject) => {
          storageWorker.onerror = event => reject(new Error(event.message || 'Storage worker error'));
          storageWorker.onmessage = ({ data: message }) => {
            if (message.type === 'ready') {
              send('swap-ready', message);
              resolve();
            }
            if (message.type === 'error') {
              fail(new Error('Swap: ' + message.message));
              reject(new Error(message.message));
            }
          };
          storageWorker.postMessage({
            type: 'init',
            memory: runtime.webSwapMemory,
            control: runtime._web_swap_mailbox(),
            data: runtime._web_swap_buffer(),
            backend: data.config.swapBackend || 'auto',
          });
        });

        runtime._web_swap_config(data.config.swapCache || 256);
      }

      send('runtime-ready');
      const exitCode = runtime.callMain(args);
      if (Number.isInteger(exitCode) && exitCode !== 0) {
        throw new Error('Inferno exited with code ' + exitCode);
      }
    } else if (data.type === 'pointer' && runtime) {
      runtime._web_pointer(data.x, data.y, data.down ? 1 : 0);
    } else if (data.type === 'home' && runtime) {
      // Simulate home button: send a key event
      runtime._web_pointer(24, 448, 1);
      setTimeout(() => runtime?._web_pointer(24, 448, 0), 50);
    } else if (data.type === 'volup' && runtime) {
      runtime._web_pointer(40, 200, 1);
      setTimeout(() => runtime?._web_pointer(40, 200, 0), 50);
    } else if (data.type === 'voldown' && runtime) {
      runtime._web_pointer(40, 700, 1);
      setTimeout(() => runtime?._web_pointer(40, 700, 0), 50);
    } else if (data.type === 'pause' && runtime) {
      runtime._web_control(data.paused ? 1 : 2);
    } else if (data.type === 'shutdown' && runtime) {
      runtime._web_control(3);
    }
  } catch (error) {
    fail(error);
  }
};
