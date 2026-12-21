// iPhone · Web — configuration

// Firmware roles required to boot iOS on Inferno
// 'required' = must be present for the kernel to boot
// disk is optional: kernel + dtb + nvram can boot to a serial console without a system disk
export const firmwareRoles = [
  ['kernel',     'Kernel',       'Mach-O kernelcache',     true],
  ['dtb',        'DeviceTree',   'Device tree / IMG4',     true],
  ['nvram',      'NVRAM',        'CHRP NVRAM store',       true],
  ['trustcache', 'TrustCache',   'Trust cache (can be empty)', false],
  ['disk',       'System Disk',  'Raw / QCOW2 system disk', false],
];

// Optional firmware
export const optionalRoles = [
  ['initrd', 'Initramfs', 'Boot RAM disk'],
  ['seprom', 'SEP ROM', 'Secure Enclave ROM'],
  ['sepfw',  'SEP Firmware', 'Decrypted SEP firmware'],
  ['ticket', 'AP Ticket', 'Apple AP ticket'],
];

// Firmware files we expect inside the .tar.zst archive
// Each maps to a QEMU input path
const roleToInput = {
  kernel: '/input/kernel',
  dtb: '/input/dtb',
  trustcache: '/input/trustcache',
  disk: '/input/disk',
  nvram: '/input/nvram',
  initrd: '/input/initrd',
  seprom: '/input/seprom',
  sepfw: '/input/sepfw',
  ticket: '/input/ticket',
};

// Build QEMU command-line args for booting iOS
export function buildBootArgs(config, files) {
  const props = [config.machine, 'trustcache=/input/trustcache'];
  if (files.seprom) props.push('sep-rom=/input/seprom', 'sep-fw=/input/sepfw');
  if (files.ticket) props.push('ticket=/input/ticket');

  const args = [
    '-M', props.join(','),
    '-accel', 'tcg,thread=single,tb-size=32',
    '-m', String(config.memory),
    '-smp', files.seprom ? '2' : '1',
    '-display', 'browser',
    '-serial', 'stdio',
    '-monitor', 'none',
    '-nic', 'none',
    '-snapshot',
    '-kernel', '/input/kernel',
    '-dtb', '/input/dtb',
    '-append', config.bootargs || '-v serial=3',
    '-drive', `if=none,id=system,file=/input/disk,format=${config.format || 'raw'}`,
    '-device', 'nvme-ns,drive=system,bus=nvme-bus.0,nsid=1',
    '-drive', 'if=none,id=nvram-store,file=/input/nvram,format=raw',
    '-device', 'apple-nvram,id=nvram,drive=nvram-store,bus=nvme-bus.0,nsid=2',
  ];

  if (files.initrd) args.push('-initrd', '/input/initrd');

  return args;
}

// Probe args for ARM64 self-test (no firmware needed)
export function probeArgs(paged = false) {
  return [
    '-nodefaults', '-M', 'virt',
    '-cpu', 'cortex-a53',
    '-accel', 'tcg,thread=single,tb-size=32',
    '-m', paged ? '4096' : '128',
    '-smp', '1',
    '-display', 'browser',
    '-serial', 'stdio',
    '-monitor', 'none',
    '-nic', 'none',
    '-kernel', '/probe.elf',
  ];
}

// Map pointer position from screen coords to 0-32767 (absolute pointer)
export function pointerPosition(rect, canvasWidth, canvasHeight, clientX, clientY) {
  const scale = Math.min(rect.width / canvasWidth, rect.height / canvasHeight);
  const offsetX = (rect.width - canvasWidth * scale) / 2;
  const offsetY = (rect.height - canvasHeight * scale) / 2;

  const x = Math.max(0, Math.min(1, (clientX - rect.left - offsetX) / (canvasWidth * scale)));
  const y = Math.max(0, Math.min(1, (clientY - rect.top - offsetY) / (canvasHeight * scale)));

  return {
    x: Math.round(x * 32767),
    y: Math.round(y * 32767),
  };
}

// Firmware auto-load URL (set to null to disable auto-download)
// Use an explicit filename since GitHub Pages does not support directory listing.
export const firmwareUrl = 'firmware/iphone-iPhone12,1-26.0.1.tar.gz';

// Validate that all required firmware files are present
export function validateFirmware(files) {
  const missing = firmwareRoles
    .filter(([id, , , required]) => required && !files[id])
    .map(([, name]) => name);
  if (missing.length) {
    return { ok: false, error: `Missing: ${missing.join(', ')}` };
  }
  if (Boolean(files.seprom) !== Boolean(files.sepfw)) {
    return { ok: false, error: 'SEP ROM and SEP firmware must be provided together' };
  }
  return { ok: true };
}
