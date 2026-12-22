// Firmware extractor worker — decompresses .tar.zst / .tar.gz and extracts firmware files
// Optimized for speed: TextDecoder for tar headers, streaming gzip, subarray views to avoid copies.
// Comprehensive diagnostics at every step.
importScripts('./fzstd.js');

const fzstd = self.fzstd;
const decoder = new TextDecoder('utf-8', { fatal: false });

// Worker-side diagnostic helper
function diag(msg) {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
  const ms = String(Date.now() % 1000).padStart(3, '0');
  console.log('[EXTRACTOR DIAG]', ts + '.' + ms, msg);
  self.postMessage({ type: 'diag', message: '[extractor] ' + msg });
}

// Error handler for uncaught errors in the worker
self.addEventListener('error', (event) => {
  diag('UNCAUGHT ERROR: ' + (event.message || 'unknown') + ' (line ' + (event.lineno || '?') + ')');
});

// Report that the worker is loaded and ready
diag('Worker loaded, fzstd=' + (typeof fzstd));

self.onmessage = async ({ data }) => {
  try {
    diag('onmessage received: type=' + data.type);
    if (data.type === 'extract') {
      diag('Extract request: fileName=' + data.fileName);

      // Data arrives as a transferred ArrayBuffer (zero-copy) — no File cloning
      if (!data.data) {
        throw new Error('No data in extract message');
      }
      const compressed = new Uint8Array(data.data);
      const fileName = data.fileName || 'firmware.tar.gz';
      const compressedSize = compressed.length;
      diag('Data received: size=' + compressedSize + ' bytes (' + (compressedSize / 1024 / 1024).toFixed(1) + 'MB)');

      // Detect compression type by file name
      const isGzip = fileName.endsWith('.gz') || fileName.endsWith('.tgz');
      const isZstd = fileName.endsWith('.zst') || fileName.endsWith('.zstd');
      diag('Compression type: gzip=' + isGzip + ' zstd=' + isZstd);

      // Report reading progress (data already arrived via transfer)
      self.postMessage({ type: 'progress', phase: 'reading', percent: 5 });
      diag('Step: decompressing…');

      let decompressed;

      if (isGzip) {
        decompressed = await decompressGzip(compressed, compressedSize);
        diag('Gzip decompression done: ' + (decompressed.length / 1024 / 1024).toFixed(1) + 'MB');
      } else if (isZstd) {
        self.postMessage({ type: 'progress', phase: 'decompressing', percent: 15 });
        diag('Starting zstd decompression…');
        // fzstd is synchronous — can't report mid-progress, but it's fast
        decompressed = fzstd.decompress(compressed);
        diag('Zstd decompression done: ' + (decompressed.length / 1024 / 1024).toFixed(1) + 'MB');
        self.postMessage({ type: 'progress', phase: 'decompressed', percent: 50 });
      } else {
        // Assume uncompressed tar
        decompressed = compressed;
        diag('No compression, using raw tar data: ' + (decompressed.length / 1024 / 1024).toFixed(1) + 'MB');
        self.postMessage({ type: 'progress', phase: 'reading', percent: 50 });
      }

      // Parse tar archive with progress
      self.postMessage({ type: 'progress', phase: 'parsing', percent: 55 });
      diag('Step: parsing tar archive…');
      const files = extractTar(decompressed, (percent) => {
        self.postMessage({ type: 'progress', phase: 'parsing', percent: 55 + Math.floor(percent * 0.2) });
      });
      const fileKeys = Object.keys(files);
      diag('Tar parsing done: ' + fileKeys.length + ' files found: ' + fileKeys.join(', '));

      // Map files to expected roles
      self.postMessage({ type: 'progress', phase: 'mapping', percent: 78 });
      diag('Step: mapping roles…');
      const mapped = mapFilesToRoles(files);
      diag('Role mapping done: ' + Object.keys(mapped).join(', '));

      // Copy each file into its own ArrayBuffer for zero-copy transfer
      // (File objects structured-cloned across workers cause NotReadableError on large files)
      self.postMessage({ type: 'progress', phase: 'packaging', percent: 85 });
      diag('Step: packaging files for transfer…');
      const resultFiles = {};
      const transferList = [];
      for (const [role, content] of Object.entries(mapped)) {
        // Copy into a fresh ArrayBuffer so it can be independently transferred
        const copy = new Uint8Array(content.length);
        copy.set(content);
        resultFiles[role] = { data: copy.buffer, name: role, size: copy.length };
        transferList.push(copy.buffer);
        diag('  packaged: ' + role + ' ' + (copy.length / 1024 / 1024).toFixed(1) + 'MB');
      }

      self.postMessage({ type: 'progress', phase: 'done', percent: 100 });
      diag('Step: sending done message with ' + transferList.length + ' ArrayBuffers');

      self.postMessage({
        type: 'done',
        files: resultFiles,
        names: Object.keys(resultFiles),
      }, transferList);

      diag('Done message sent successfully');
    }
  } catch (error) {
    diag('EXCEPTION: ' + error.message + ' | stack: ' + (error.stack || 'none').split('\n').slice(0, 3).join(' | '));
    self.postMessage({ type: 'error', message: error.message || String(error) });
  }
};

// ===== Gzip decompression with streaming + progress =====
async function decompressGzip(compressed, compressedSize) {
  self.postMessage({ type: 'progress', phase: 'decompressing', percent: 10 });

  diag('decompressGzip: creating DecompressionStream');

  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();

  // Write all compressed data in one go — DecompressionStream handles internally
  await writer.write(compressed);
  writer.close();
  diag('decompressGzip: wrote ' + compressedSize + ' bytes to DecompressionStream');

  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  let lastReport = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;

    // Report progress based on compressed bytes consumed vs total
    // We approximate: as we accumulate more decompressed data, we've consumed more input
    const progress = Math.min(45, 10 + Math.floor((total / (compressedSize * 4)) * 35));
    if (progress - lastReport >= 5) {
      lastReport = progress;
      self.postMessage({ type: 'progress', phase: 'decompressing', percent: progress });
      diag('decompressGzip: progress ' + progress + '% (' + total + ' bytes decompressed)');
    }
  }

  diag('decompressGzip: stream complete, merging ' + chunks.length + ' chunks');

  // Merge chunks into single buffer
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  self.postMessage({ type: 'progress', phase: 'decompressed', percent: 50 });
  return merged;
}

// ===== Optimized tar archive parser (USTAR format) =====
function extractTar(data, onProgress) {
  const files = {};
  const totalLen = data.length;
  let offset = 0;
  let fileCount = 0;

  while (offset + 512 <= totalLen) {
    // Check for end-of-archive: two consecutive zero blocks
    // Fast check: first 4 bytes of header being zero is a strong signal
    const header = data.subarray(offset, offset + 512);
    if (header[0] === 0 && header[1] === 0 && header[2] === 0 && header[3] === 0) {
      break;
    }

    // Read filename (100 bytes at offset 0) using TextDecoder
    const nameEnd = header.indexOf(0);
    const name = decoder.decode(header.subarray(0, nameEnd > 0 ? nameEnd : 100));

    // Read file size (12 bytes at offset 124, octal)
    const sizeStr = decoder.decode(header.subarray(124, 136)).trim();
    const size = parseInt(sizeStr, 8) || 0;

    // Read file type (1 byte at offset 156)
    const typeFlag = String.fromCharCode(header[156]);

    // Read magic (6 bytes at offset 257)
    const magic = decoder.decode(header.subarray(257, 263));

    // Check if this is a valid tar header
    if (!name || (!magic.includes('ustar') && size === 0 && typeFlag === '\0')) {
      offset += 512;
      continue;
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;

    if (typeFlag === '5' || typeFlag === '\0') {
      // Directory — skip
    } else if (typeFlag === '0' || typeFlag === '' || typeFlag === '\0') {
      // Regular file
      if (size > 0 && dataEnd <= totalLen) {
        // Use subarray view — no copy. File accepts ArrayBufferView.
        const content = data.subarray(dataStart, dataEnd);
        const basename = name.includes('/') ? name.split('/').pop() : name;
        if (!files[basename]) {
          files[basename] = content;
        }
        if (!files[name]) {
          files[name] = content;
        }
        fileCount++;
      }
    }

    // Tar blocks are 512-byte aligned
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    // Report progress through the archive
    if (onProgress && offset % (1024 * 1024) < 512) {
      onProgress(Math.floor((offset / totalLen) * 100));
    }
  }

  return files;
}

// ===== Map extracted tar filenames to firmware roles =====
function mapFilesToRoles(files) {
  const roleMap = {};
  const allFiles = Object.keys(files);

  // Try common naming patterns for each role
  const patterns = {
    kernel: ['kernel', 'kernelcache', 'mach_kernel', 'Image.kernelcache'],
    dtb: ['dtb', 'devicetree', 'device_tree', 'dt.dtb', 'AppleLogo'],
    trustcache: ['trustcache', 'trust_cache', 'trustedcache'],
    disk: ['disk', 'system', 'rootfs', 'root', 'ios.img', 'ios.raw', 'ios.qcow2', 'filesystem'],
    nvram: ['nvram', 'NVRAM', 'nvram.bin'],
    initrd: ['initrd', 'initramfs', 'ramdisk'],
    seprom: ['seprom', 'sep_rom'],
    sepfw: ['sepfw', 'sep_fw', 'sep_firmware'],
    ticket: ['ticket', 'ap_ticket', 'APTicket'],
  };

  const used = new Set();

  for (const [role, namePatterns] of Object.entries(patterns)) {
    for (const fileName of allFiles) {
      if (used.has(fileName)) continue;
      const base = fileName.split('/').pop().toLowerCase();
      for (const pattern of namePatterns) {
        if (base.includes(pattern.toLowerCase())) {
          roleMap[role] = files[fileName];
          used.add(fileName);
          break;
        }
      }
      if (roleMap[role]) break;
    }
  }

  // If we only found a single large file, it might be the disk
  if (!roleMap.disk) {
    for (const fileName of allFiles) {
      if (!used.has(fileName) && files[fileName].length > 100 * 1024 * 1024) {
        roleMap['disk'] = files[fileName];
        used.add(fileName);
        break;
      }
    }
  }

  return roleMap;
}
