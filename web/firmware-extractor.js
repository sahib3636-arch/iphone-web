// Firmware extractor worker — decompresses .tar.zst / .tar.gz and extracts firmware files
importScripts('./fzstd.js');

const fzstd = self.fzstd;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'extract') {
      const file = data.file;
      const arrayBuffer = await file.arrayBuffer();
      const compressed = new Uint8Array(arrayBuffer);

      // Detect compression type by file name
      const isGzip = file.name.endsWith('.gz') || file.name.endsWith('.tgz');
      const isZstd = file.name.endsWith('.zst') || file.name.endsWith('.zstd');

      self.postMessage({ type: 'progress', phase: 'decompressing', percent: 10 });

      let decompressed;
      if (isGzip) {
        // Use DecompressionStream API for gzip
        const ds = new DecompressionStream('gzip');
        const writer = ds.writable.getWriter();
        writer.write(compressed);
        writer.close();
        const reader = ds.readable.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          total += value.length;
        }
        // Merge chunks
        decompressed = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          decompressed.set(chunk, offset);
          offset += chunk.length;
        }
      } else if (isZstd) {
        // Use fzstd for zstd
        decompressed = fzstd.decompress(compressed);
      } else {
        // Assume uncompressed tar
        decompressed = compressed;
      }

      self.postMessage({ type: 'progress', phase: 'decompressing', percent: 40 });

      // Parse tar archive
      const files = extractTar(decompressed);

      self.postMessage({ type: 'progress', phase: 'parsing', percent: 80 });

      // Map files to expected roles
      const mapped = mapFilesToRoles(files);

      self.postMessage({ type: 'progress', phase: 'done', percent: 100 });

      // Convert to File objects for the emulator worker
      const resultFiles = {};
      for (const [role, content] of Object.entries(mapped)) {
        resultFiles[role] = new File([content], role, { type: 'application/octet-stream' });
      }

      self.postMessage({
        type: 'done',
        files: resultFiles,
        names: Object.keys(resultFiles),
      });
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message || String(error) });
  }
};

// Minimal tar archive parser (USTAR format)
function extractTar(data) {
  const files = {};
  let offset = 0;

  while (offset + 512 <= data.length) {
    // Check for end-of-archive (two consecutive zero blocks)
    const header = data.subarray(offset, offset + 512);
    let isZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { isZero = false; break; }
    }
    if (isZero) break;

    // Read filename (100 bytes at offset 0)
    const nameEnd = header.indexOf(0);
    const name = headerToStr(header.subarray(0, nameEnd));

    // Read file size (12 bytes at offset 124, octal)
    const sizeStr = headerToStr(header.subarray(124, 136)).trim();
    const size = parseInt(sizeStr, 8) || 0;

    // Read file type (1 byte at offset 156)
    const typeFlag = String.fromCharCode(header[156]);

    // Read link name (100 bytes at offset 157)
    const linkNameEnd = header.indexOf(0, 157);
    const linkName = headerToStr(header.subarray(157, linkNameEnd > 0 ? linkNameEnd : 257));

    // Read magic (6 bytes at offset 257)
    const magic = headerToStr(header.subarray(257, 263));

    // Check if this is a valid tar header
    if (!name || (!magic.includes('ustar') && size === 0 && typeFlag === '\0')) {
      offset += 512;
      continue;
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;

    if (typeFlag === '5' || typeFlag === '\0') {
      // Directory — recurse into it (simplified: we look for known filenames)
      // For now, just skip directories
    } else if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '') {
      // Regular file
      if (size > 0 && dataEnd <= data.length) {
        const content = data.slice(dataStart, dataEnd);
        // Use full path as key, but also check basename
        const basename = name.includes('/') ? name.split('/').pop() : name;
        files[basename] = content;
        // Also store under full path
        if (!files[name]) files[name] = content;
      }
    }

    // Tar blocks are 512-byte aligned
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;
  }

  return files;
}

function headerToStr(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) break;
    str += String.fromCharCode(bytes[i]);
  }
  return str;
}

// Map extracted tar filenames to firmware roles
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
        roleMap.disk = files[fileName];
        used.add(fileName);
        break;
      }
    }
  }

  return roleMap;
}
