// Firmware extractor worker — decompresses .tar.zst / .tar.gz and extracts firmware files
// Optimized for speed: TextDecoder for tar headers, streaming gzip, subarray views to avoid copies.
importScripts('./fzstd.js');

const fzstd = self.fzstd;
const decoder = new TextDecoder('utf-8', { fatal: false });

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'extract') {
      // Data arrives as a transferred ArrayBuffer (zero-copy) — no File cloning
      const compressed = new Uint8Array(data.data);
      const fileName = data.fileName || 'firmware.tar.gz';
      const compressedSize = compressed.length;

      // Detect compression type by file name
      const isGzip = fileName.endsWith('.gz') || fileName.endsWith('.tgz');
      const isZstd = fileName.endsWith('.zst') || fileName.endsWith('.zstd');

      // Report reading progress (data already arrived via transfer)
      self.postMessage({ type: 'progress', phase: 'reading', percent: 5 });

      let decompressed;

      if (isGzip) {
        decompressed = await decompressGzip(compressed, compressedSize);
      } else if (isZstd) {
        self.postMessage({ type: 'progress', phase: 'decompressing', percent: 15 });
        // fzstd is synchronous — can't report mid-progress, but it's fast
        decompressed = fzstd.decompress(compressed);
        self.postMessage({ type: 'progress', phase: 'decompressed', percent: 50 });
      } else {
        // Assume uncompressed tar
        decompressed = compressed;
        self.postMessage({ type: 'progress', phase: 'reading', percent: 50 });
      }

      // Parse tar archive with progress
      self.postMessage({ type: 'progress', phase: 'parsing', percent: 55 });
      const files = extractTar(decompressed, (percent) => {
        self.postMessage({ type: 'progress', phase: 'parsing', percent: 55 + Math.floor(percent * 0.2) });
      });

      // Map files to expected roles
      self.postMessage({ type: 'progress', phase: 'mapping', percent: 78 });
      const mapped = mapFilesToRoles(files);

      // Copy each file into its own ArrayBuffer for zero-copy transfer
      // (File objects structured-cloned across workers cause NotReadableError on large files)
      self.postMessage({ type: 'progress', phase: 'packaging', percent: 85 });
      const resultFiles = {};
      const transferList = [];
      for (const [role, content] of Object.entries(mapped)) {
        // Copy into a fresh ArrayBuffer so it can be independently transferred
        const copy = new Uint8Array(content.length);
        copy.set(content);
        resultFiles[role] = { data: copy.buffer, name: role, size: copy.length };
        transferList.push(copy.buffer);
      }

      self.postMessage({ type: 'progress', phase: 'done', percent: 100 });

      self.postMessage({
        type: 'done',
        files: resultFiles,
        names: Object.keys(resultFiles),
      }, transferList);
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message || String(error) });
  }
};

// ===== Gzip decompression with streaming + progress =====
async function decompressGzip(compressed, compressedSize) {
  self.postMessage({ type: 'progress', phase: 'decompressing', percent: 10 });

  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();

  // Write all compressed data in one go — DecompressionStream handles internally
  await writer.write(compressed);
  writer.close();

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
    }
  }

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
