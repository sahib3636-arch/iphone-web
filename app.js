// iPhone · Web — main controller
import { buildBootArgs, probeArgs, pointerPosition, validateFirmware, firmwareRoles, firmwareUrl } from './config.js';
import { ensureIsolation } from './isolation.js';

const $ = id => document.getElementById(id);

let worker, extractorWorker;
let runtimeReady = false, active = false, mode = '';
let firmwareFiles = {};
let startedAt = 0, frameCount = 0;
let bootTimeout;
let browserReady = false;
let runtimeAvailable = false;
let pointer = null;

const log = text => {
  const el = $('console-output');
  el.textContent += text;
  el.scrollTop = el.scrollHeight;
};

function setError(message) {
  const el = $('error-msg');
  if (message) { el.textContent = message; el.hidden = false; }
  else { el.hidden = true; }
}

function setStatus(text, ok = null) {
  const pill = $('browser-status');
  pill.querySelector('.dot') && (pill.querySelector('i.dot') || (() => {
    const i = document.createElement('i');
    i.className = 'dot';
    pill.insertBefore(i, pill.firstChild);
  })());
  if (ok === true) pill.classList.add('ok');
  else if (ok === false) pill.classList.add('fail');
  else pill.classList.remove('ok', 'fail');
  pill.innerHTML = `<i class="dot"></i> ${text}`;
}

function setBootStatus(text) {
  $('boot-status').textContent = text;
}

function setProgress(percent, text) {
  const bar = $('firmware-progress');
  if (percent >= 0) {
    bar.hidden = false;
    $('progress-fill').style.width = percent + '%';
    $('progress-text').textContent = text + ' ' + percent + '%';
  } else {
    bar.hidden = true;
  }
}

function setFirmwareInfo(text) {
  $('firmware-info').textContent = text;
}

function updateStartButton() {
  const ready = browserReady && runtimeAvailable && firmwareFiles && Object.keys(firmwareFiles).length > 0;
  $('start-btn').disabled = !ready;

  // Show what's blocking the boot button
  if (!browserReady && !runtimeAvailable) {
    setFirmwareInfo('Waiting for browser and runtime…');
  } else if (!runtimeAvailable) {
    setFirmwareInfo('Runtime not available');
  } else if (!browserReady) {
    setFirmwareInfo('Browser not ready (needs SharedArrayBuffer)');
  } else if (!firmwareFiles || Object.keys(firmwareFiles).length === 0) {
    setFirmwareInfo('No firmware loaded — click "Load firmware" or "Auto-load"');
  } else {
    const validation = validateFirmware(firmwareFiles);
    if (!validation.ok) {
      setFirmwareInfo(validation.error);
    }
  }
}

// ===== Load firmware from URL =====
async function loadFirmwareFromUrl() {
  if (!firmwareUrl) {
    setError('Auto-load URL not configured. Set firmwareUrl in config.js');
    return;
  }
  setFirmwareInfo('Downloading firmware…');
  setProgress(0, 'Downloading');
  setError(null);
  try {
    let fileUrl = firmwareUrl;
    const resp = await fetch(fileUrl);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const contentType = resp.headers.get('content-type') || '';

    // If the server returns HTML (directory listing), parse for firmware archives
    if (contentType.includes('text/html')) {
      const html = await resp.text();
      const match = html.match(/href="([^"]+\.(?:tar\.zst|tar\.gz|tgz))"/);
      if (!match) throw new Error('No firmware archive found in directory');
      const base = firmwareUrl.endsWith('/') ? firmwareUrl : firmwareUrl + '/';
      fileUrl = base + match[1];
    }

    const fileResp = await fetch(fileUrl);
    if (!fileResp.ok) throw new Error('HTTP ' + fileResp.status);
    const fileName = fileUrl.split('/').pop() || 'firmware.tar.gz';

    // Read ArrayBuffer directly — avoids File/Blob structured-clone issues
    // (NotReadableError on large files posted to workers)
    const arrayBuffer = await fileResp.arrayBuffer();

    // Transfer the ArrayBuffer (zero-copy) to the extractor worker
    extractorWorker.postMessage(
      { type: 'extract', data: arrayBuffer, fileName },
      [arrayBuffer]
    );
  } catch (e) {
    setFirmwareInfo('Auto-load failed');
    setError(e.message);
    setProgress(-1);
  }
}

// ===== Browser capability check =====
async function checkBrowser() {
  const checks = [];

  // WebAssembly
  const hasWasm = typeof WebAssembly === 'object';
  checks.push(hasWasm);

  // SharedArrayBuffer + cross-origin isolation
  let hasSAB = false;
  let hasCOI = false;
  try {
    if (!await ensureIsolation()) {
      setError('Cross-origin isolation failed. Reload the page.');
      return false;
    }
    hasSAB = typeof SharedArrayBuffer !== 'undefined';
    hasCOI = self.crossOriginIsolated;
    checks.push(hasSAB);
    checks.push(hasCOI);
  } catch (e) {
    setError('Isolation error: ' + e.message);
    return false;
  }

  browserReady = checks.every(Boolean);
  if (browserReady) {
    setStatus('Browser ready', true);
  } else {
    setStatus('Browser not ready', false);
    setError('This browser needs SharedArrayBuffer and cross-origin isolation. Try Chrome on Android.');
  }

  return browserReady;
}

// ===== Check runtime availability =====
let engineType = 'TCI';
async function checkRuntime() {
  try {
    const resp = await fetch(new URL('./runtime/manifest.json', import.meta.url));
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const manifest = await resp.json();
    runtimeAvailable = !!(manifest.files?.['inferno.mjs'] && manifest.files?.['qemu-system-aarch64.wasm']);
    // Detect engine type: TCG JIT (wasm64) or TCI (wasm32 interpreter)
    // The manifest may include an "engine" field, or we infer from build config
    engineType = manifest.engine || (manifest.cpu === 'wasm64' ? 'TCG JIT' : 'TCI');
  } catch {
    runtimeAvailable = false;
  }
  if (!runtimeAvailable) {
    setError('WASM runtime not found. Run the build first.');
  }
  return runtimeAvailable;
}

// ===== Firmware extraction =====
function setupFirmwareExtractor() {
    extractorWorker = new Worker(new URL('./firmware-extractor.js', import.meta.url));

    extractorWorker.onerror = (event) => {
      setFirmwareInfo('Extractor worker error');
      setError('Extractor: ' + (event.message || 'unknown error'));
      setProgress(-1);
    };

    extractorWorker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      const phaseLabels = {
        reading: 'Reading file…',
        decompressing: 'Decompressing…',
        decompressed: 'Decompressed',
        parsing: 'Extracting files…',
        mapping: 'Mapping roles…',
        packaging: 'Packaging…',
        done: 'Done',
      };
      setProgress(data.percent, phaseLabels[data.phase] || data.phase + '…');
    } else if (data.type === 'done') {
      firmwareFiles = data.files;
      const names = data.names || Object.keys(data.files);
      const sizes = names.map(n => `${n}(${(firmwareFiles[n].size / 1024 / 1024).toFixed(1)}MB)`).join(', ');
      setFirmwareInfo(`${names.length} files: ${sizes}`);
      setProgress(-1);
      setError(null);
      updateStartButton();

      // Show which required roles are missing
      const validation = validateFirmware(firmwareFiles);
      if (!validation.ok) {
        setFirmwareInfo(validation.error);
      }
    } else if (data.type === 'error') {
      setFirmwareInfo('Extraction failed');
      setError(data.message);
      setProgress(-1);
    }
  };
}

// ===== Probe / Self-test =====
async function startProbe() {
  if (!browserReady || !runtimeAvailable) {
    setError('Browser or runtime not ready.');
    return;
  }

  setError(null);
  $('setup-screen').hidden = true;
  $('device-screen').hidden = false;
  $('console-panel').hidden = false;

  mode = 'probe';
  active = true;
  frameCount = 0;
  $('boot-spinner').style.display = 'block';
  setBootStatus('Running ARM64 self-test…');
  $('phone-overlay').classList.remove('hidden');

  log('=== Engine Self-Test Started ===\n');
  log('[runtime] Starting emulator worker (probe mode, no firmware)…\n');

  worker = new Worker(new URL('./emulator-worker.js', import.meta.url), { type: 'module' });

  worker.onerror = event => {
    event.preventDefault();
    log('[ERROR] Worker error: ' + (event.message || 'unknown') + '\n');
    log('[ERROR] Filename: ' + (event.filename || '?') + ' Line: ' + (event.lineno || '?') + '\n');
    setBootStatus('Probe failed — worker error');
  };

  worker.onmessage = ({ data }) => handleWorkerMessage(data);

  log('[runtime] Posting start message to worker (probe mode)…\n');

  worker.postMessage({
    type: 'start',
    mode: 'probe',
    config: { swap: false },
  });
}

// ===== Boot =====
async function startBoot() {
  if (!browserReady || !runtimeAvailable) return;

  const config = {
    machine: $('device-select').value,
    memory: Number($('memory-select').value),
    swap: $('swap-enable').checked,
    swapCache: 256,
    swapBackend: 'auto',
    format: 'raw',
    bootargs: '-v serial=3',
  };

  // Validate firmware
  const validation = validateFirmware(firmwareFiles);
  if (!validation.ok) {
    setError(validation.error);
    return;
  }

  setError(null);
  $('setup-screen').hidden = true;
  $('device-screen').hidden = false;
  $('console-panel').hidden = false;

  mode = 'ios';
  active = true;
  frameCount = 0;
  $('frames') && ($('frames').textContent = '0');
  $('boot-spinner').style.display = 'block';
  setBootStatus('Booting iOS…');
  $('phone-overlay').classList.remove('hidden');

  // Clear and initialize console with diagnostics
  log('=== Boot Session Started ===\n');
  log(`[config] machine=${config.machine} memory=${config.memory}MB swap=${config.swap}\n`);
  log(`[firmware] ${Object.keys(firmwareFiles).length} files loaded\n`);
  for (const [role, file] of Object.entries(firmwareFiles)) {
    log(`  - ${role}: ${file.size} bytes\n`);
  }
  log('[runtime] Starting emulator worker…\n');

  // Start emulator worker
  worker = new Worker(new URL('./emulator-worker.js', import.meta.url), { type: 'module' });

  worker.onerror = event => {
    event.preventDefault();
    log('[ERROR] Worker error: ' + (event.message || 'unknown') + '\n');
    log('[ERROR] Filename: ' + (event.filename || '?') + ' Line: ' + (event.lineno || '?') + '\n');
    setBootStatus('Boot failed — worker error');
  };

  worker.onmessage = ({ data }) => {
    handleWorkerMessage(data);
  };

  // 30-second diagnostic check + 180-second timeout for boot
  bootTimeout = setTimeout(() => {
    if (active && !runtimeReady) {
      setBootStatus('Loading runtime (WASM is large, may take a while)…');
      log('[INFO] 30s elapsed, still loading WASM runtime (16MB module, normal on first load)\n');
    }
  }, 30000);

  setTimeout(() => {
    if (active && !runtimeReady) {
      setBootStatus('Boot taking longer than expected…');
      log('[WARN] 120s elapsed, still waiting for runtime. Check console for errors.\n');
    }
  }, 120000);

  log('[runtime] Posting start message to worker…\n');

  // Transfer all firmware ArrayBuffers (zero-copy) — avoids File structured-clone NotReadableError
  const transferList = Object.values(firmwareFiles).map(f => f.data);

  worker.postMessage({
    type: 'start',
    mode: 'ios',
    config,
    files: firmwareFiles,
  }, transferList);
}

function handleWorkerMessage(data) {
  switch (data.type) {
    case 'serial':
      log(data.text);
      // Check for probe success
      if (mode === 'probe') {
        if (data.text.includes('INFERNO_WASM_ARM64_OK') || data.text.includes('ARM64_HIGH_ADDRESS_OK')) {
          setBootStatus('✓ ARM64 self-test passed!');
          log('\n[SUCCESS] ARM64 engine verified — runtime is working.\n');
        }
        if (data.text.includes('panic') || data.text.includes('error') || data.text.includes('fatal')) {
          setBootStatus('Probe error — see console');
        }
        return;
      }
      // Check for iOS boot indicators
      if (data.text.includes('Inferno') || data.text.includes('qemu') || data.text.includes('boot')) {
        setBootStatus('Booting…');
      }
      if (data.text.includes('panic') || data.text.includes('error') || data.text.includes('fatal')) {
        setBootStatus('Boot error — see console');
      }
      break;

    case 'arguments':
      log('$ qemu-system-aarch64 ' + data.args.map(a => a.includes(' ') ? JSON.stringify(a) : a).join(' ') + '\n\n');
      break;

    case 'swap-ready':
      log('[swap] ' + (data.backend || 'OPFS').toUpperCase() + ' ready\n');
      break;

    case 'runtime-ready':
      runtimeReady = true;
      clearTimeout(bootTimeout);
      if (mode === 'probe') {
        setBootStatus('Engine running — checking ARM64…');
      } else {
        setBootStatus('Runtime started — waiting for iOS…');
      }
      log('[runtime] Inferno engine ready\n');
      break;

    case 'display-ready':
      if (mode === 'probe') {
        setBootStatus('Display active — checking ARM64…');
      } else {
        setBootStatus('Display active — waiting for frames…');
      }
      break;

    case 'frame':
      handleFrame(data);
      break;

    case 'paused':
      setBootStatus(data.paused ? 'Paused' : 'Running…');
      break;

    case 'error':
      log('[ERROR] ' + data.message + '\n');
      setBootStatus('Error: ' + data.message);
      break;

    case 'exit':
      log('[exit ' + data.code + ']\n');
      finishSession(data.code ? 'failed' : 'stopped');
      break;
  }
}

function handleFrame(data) {
  const canvas = $('phone-canvas');
  if (canvas.width !== data.width || canvas.height !== data.height) {
    canvas.width = data.width;
    canvas.height = data.height;
  }

  try {
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.putImageData(new ImageData(new Uint8ClampedArray(data.buffer), data.width, data.height), 0, 0);
  } catch (e) {
    // Ignore frame errors — some browsers may have issues with large ImageData
  }

  // Hide overlay on first frame
  $('phone-overlay').classList.add('hidden');
  $('boot-spinner').style.display = 'none';
  setBootStatus('Running');

  frameCount++;
}

function finishSession(state = '') {
  clearTimeout(bootTimeout);
  if (worker) {
    worker.terminate();
    worker = null;
  }
  active = false;
  runtimeReady = false;
  $('setup-screen').hidden = false;
  $('device-screen').hidden = true;
  $('boot-spinner').style.display = 'block';
  if (mode === 'probe') {
    setBootStatus('Test Engine');
  } else {
    setBootStatus('Booting iOS…');
  }
  $('phone-overlay').classList.remove('hidden');

  if (state === 'failed') {
    setError('Session ended with error. Check console for details.');
  }
}

// ===== Pointer input =====
function sendPointer(event, down) {
  if (!worker || !active) return;
  const canvas = $('phone-canvas');
  const rect = canvas.getBoundingClientRect();
  const pos = pointerPosition(rect, canvas.width, canvas.height, event.clientX, event.clientY);
  worker.postMessage({ type: 'pointer', ...pos, down });
}

function setupPointerInput() {
  const canvas = $('phone-canvas');

  canvas.addEventListener('pointerdown', event => {
    if (pointer !== null) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    sendPointer(event, true);
  });

  canvas.addEventListener('pointermove', event => {
    if (pointer === event.pointerId) sendPointer(event, true);
  });

  const endPointer = event => {
    if (pointer !== event.pointerId) return;
    sendPointer(event, false);
    pointer = null;
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  window.addEventListener('blur', () => {
    if (pointer !== null) {
      worker?.postMessage({ type: 'pointer', x: 0, y: 0, down: false });
      pointer = null;
    }
  });
}

// ===== Controls =====
function setupControls() {
  $('start-btn').addEventListener('click', startBoot);

  $('probe-btn').addEventListener('click', startProbe);

  $('firmware-btn').addEventListener('click', () => {
    $('firmware-file').click();
  });

  $('autoload-btn').addEventListener('click', () => loadFirmwareFromUrl());

  // Expose for auto-load on init
  window.__loadFirmware = loadFirmwareFromUrl;

  $('firmware-file').addEventListener('change', async event => {
    const file = event.target.files[0];
    if (!file) return;

    setFirmwareInfo('Extracting…');
    setProgress(0, 'Starting');
    setError(null);

    // Read ArrayBuffer and transfer (zero-copy) — avoids File structured-clone issues
    const arrayBuffer = await file.arrayBuffer();
    const fileName = file.name;
    extractorWorker.postMessage(
      { type: 'extract', data: arrayBuffer, fileName },
      [arrayBuffer]
    );
  });

  $('stop-btn').addEventListener('click', () => {
    log('\n[Session stopped]\n');
    finishSession('stopped');
  });

  $('lock-btn').addEventListener('click', () => {
    // Toggle pause/resume — acts as lock/wake
    const paused = $('lock-btn').dataset.paused === '1';
    worker?.postMessage({ type: 'pause', paused: !paused });
    $('lock-btn').dataset.paused = String(!paused);
  });

  $('home-btn').addEventListener('click', () => {
    worker?.postMessage({ type: 'home' });
  });

  $('vol-up').addEventListener('click', () => {
    worker?.postMessage({ type: 'volup' });
  });

  $('vol-down').addEventListener('click', () => {
    worker?.postMessage({ type: 'voldown' });
  });

  $('screenshot-btn').addEventListener('click', () => {
    const canvas = $('phone-canvas');
    canvas.toBlob(blob => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'iphone-screen-' + Date.now() + '.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  });

  $('console-toggle').addEventListener('click', () => {
    const panel = $('console-panel');
    panel.classList.toggle('collapsed');
  });

  $('console-clear').addEventListener('click', () => {
    $('console-output').textContent = '';
  });

  // Memory slider max update based on swap
  $('swap-enable').addEventListener('change', () => {
    const swap = $('swap-enable').checked;
    const memSelect = $('memory-select');
    if (swap) {
      memSelect.querySelector('option[value="4096"]').disabled = false;
    } else {
      if (Number(memSelect.value) > 1792) memSelect.value = '1024';
      memSelect.querySelector('option[value="4096"]').disabled = true;
    }
  });
}

// ===== Init =====
async function init() {
  // Check browser capabilities
  const browserOk = await checkBrowser();

  if (browserOk) {
    setupFirmwareExtractor();
    setupControls();
    setupPointerInput();

    // Check runtime
    const runtimeOk = await checkRuntime();
    if (runtimeOk) {
      $('firmware-section').hidden = false;
      $('browser-status').innerHTML = '<i class="dot"></i> Ready to boot';
      $('browser-status').classList.add('ok');

      // Show engine type
      const badge = $('engine-badge');
      badge.hidden = false;
      if (engineType === 'TCG JIT') {
        badge.textContent = '⚙ TCG JIT';
        badge.className = 'engine-badge jit';
      } else {
        badge.textContent = 'TCI Interpreter';
        badge.className = 'engine-badge tci';
      }

      // Auto-load firmware if URL is configured
      if (firmwareUrl) {
        loadFirmwareFromUrl();
      }
    }

    // Load saved config
    try {
      const stored = JSON.parse(localStorage.getItem('iphone-web-config') || 'null');
      if (stored) {
        if (['t8030', 's8000'].includes(stored.machine)) $('device-select').value = stored.machine;
        if (Number.isInteger(stored.memory)) $('memory-select').value = String(stored.memory);
        if (typeof stored.swap === 'boolean') $('swap-enable').checked = stored.swap;
      }
    } catch {}

    // Save config on changes
    const saveConfig = () => {
      try {
        localStorage.setItem('iphone-web-config', JSON.stringify({
          machine: $('device-select').value,
          memory: Number($('memory-select').value),
          swap: $('swap-enable').checked,
        }));
      } catch {}
    };
    $('device-select').addEventListener('change', saveConfig);
    $('memory-select').addEventListener('change', saveConfig);
    $('swap-enable').addEventListener('change', saveConfig);
  }
}

init();
