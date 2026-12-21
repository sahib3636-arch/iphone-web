#!/bin/bash
# Firmware preparation — downloads kernelcache + DeviceTree from Apple's CDN
# using partial ranged downloads (no full IPSW needed). Keyless since iOS 9.
#
# The ipsw CLI (blacktop/ipsw) handles LZFSE decompression internally:
#   - ipsw extract --kernel --remote <url> → downloads kernelcache via HTTP range,
#     decompresses LZFSE, outputs Mach-O kernelcache
#   - ipsw extract --pattern 'DeviceTree' --remote <url> → downloads DeviceTree IM4P
#   - ipsw img4 im4p extract <file> --output <out> → extracts decompressed payload
#
# IMPORTANT: This script produces a kernel-boot firmware pack (kernel + dtb + nvram
# + trustcache). This allows the XNU kernel to boot and show serial console output.
#
# To reach the iOS home screen (SpringBoard), you need a SYSTEM DISK (root image)
# created by running `idevicerestore --erase` against a QEMU-attached root disk.
# That process must be done on a host machine (macOS/Linux) with the full Inferno
# setup — it cannot be done in a browser. See: https://chefkiss.dev/guides/inferno/
#
# The disk is OPTIONAL for kernel-boot. The web emulator's "Test Engine" button
# verifies the ARM64 runtime without any firmware at all.

set -euo pipefail

# --- Configuration ---
DEVICE="${DEVICE:-iPhone12,1}"        # iPhone 11 (T8030)
IOS_VERSION="${IOS_VERSION:-14.0}"    # Most-tested iOS version for Inferno
IOS_BUILD="${IOS_BUILD:-18A5351d}"    # Build number for beta 5
OUTPUT="${OUTPUT:-firmware.tar.gz}"
WORKDIR="${WORKDIR:-$(mktemp -d)}"

echo "=== iPhone · Web — Firmware Preparation ==="
echo "Device:  $DEVICE"
echo "iOS:     $IOS_VERSION ($IOS_BUILD)"
echo "Output:  $OUTPUT"
echo "Work:    $WORKDIR"
echo
echo "NOTE: This produces a kernel-boot firmware pack (no system disk)."
echo "      Use 'Test Engine' to verify the runtime without firmware."
echo "      For iOS home screen, a system disk is required (see header comment)."
echo

# --- Check prerequisites ---
for cmd in ipsw tar zstd; do
    if ! command -v "$cmd" &>/dev/null; then
        echo "ERROR: '$cmd' not found. Install with:"
        echo "  ipsw:   https://github.com/blacktop/ipsw/releases"
        echo "  zstd:   apt-get install zstd"
        exit 1
    fi
done

mkdir -p "$WORKDIR"/{kernel,dt,package}

# --- 1. Get the IPSW URL from Apple's CDN ---
echo "[1/5] Resolving IPSW URL..."
IPSW_URL=$(ipsw download ipsw --device "$DEVICE" --version "$IOS_VERSION" --urls 2>/dev/null | head -1)
if [ -z "$IPSW_URL" ]; then
    # Try with specific build
    IPSW_URL=$(ipsw download ipsw --device "$DEVICE" --build "$IOS_BUILD" --urls 2>/dev/null | head -1)
fi
if [ -z "$IPSW_URL" ]; then
    echo "ERROR: Could not resolve IPSW URL for $DEVICE $IOS_VERSION"
    echo "Available versions:"
    ipsw download ipsw --device "$DEVICE" --urls 2>/dev/null | head -5
    exit 1
fi
echo "  URL: $IPSW_URL"

# --- 2. Extract kernelcache from remote IPSW (partial ranged download) ---
echo "[2/5] Extracting kernelcache from Apple CDN (partial download)..."
ipsw extract --kernel --remote "$IPSW_URL" -o "$WORKDIR/kernel" 2>&1 | tail -5

KERNEL_FILE=$(find "$WORKDIR/kernel" -name 'kernelcache.research.*' -type f | head -1)
if [ -z "$KERNEL_FILE" ]; then
    KERNEL_FILE=$(find "$WORKDIR/kernel" -name 'kernelcache*' -type f | head -1)
fi
if [ -z "$KERNEL_FILE" ]; then
    echo "ERROR: Kernelcache not found after extraction"
    exit 1
fi

# ipsw already decompresses LZFSE — output is Mach-O
cp "$KERNEL_FILE" "$WORKDIR/package/kernel"
echo "  Kernelcache: $(du -h "$KERNEL_FILE" | cut -f1) (Mach-O, decompressed)"

# --- 3. Extract DeviceTree from remote IPSW (partial ranged download) ---
echo "[3/5] Extracting DeviceTree from Apple CDN (partial download)..."
ipsw extract --pattern 'DeviceTree' --remote "$IPSW_URL" -o "$WORKDIR/dt" 2>&1 | tail -5

DT_FILE=$(find "$WORKDIR/dt" -name 'DeviceTree*.im4p' -type f | head -1)
if [ -z "$DT_FILE" ]; then
    DT_FILE=$(find "$WORKDIR/dt" -name 'DeviceTree*' -type f | head -1)
fi
if [ -z "$DT_FILE" ]; then
    echo "ERROR: DeviceTree not found after extraction"
    exit 1
fi

# Extract the IM4P payload (ipsw handles LZFSE decompression internally)
echo "  Extracting IM4P payload..."
ipsw img4 im4p extract "$DT_FILE" --output "$WORKDIR/package/dtb" 2>&1 | tail -3

if [ ! -s "$WORKDIR/package/dtb" ]; then
    echo "ERROR: DeviceTree payload extraction failed"
    exit 1
fi
echo "  DeviceTree: $(du -h "$WORKDIR/package/dtb" | cut -f1) (decompressed payload)"

# --- 4. Create NVRAM (empty 8 KiB works for boot) ---
echo "[4/5] Creating NVRAM..."
truncate -s 8K "$WORKDIR/package/nvram"
echo "  NVRAM: 8 KiB"

# --- 5. Create TrustCache (empty for initial boot) ---
echo "[5/5] Creating TrustCache..."
truncate -s 0 "$WORKDIR/package/trustcache"
echo "  TrustCache: empty"

# --- Package ---
echo
echo "Packaging firmware..."
cd "$WORKDIR/package"
tar --gzip -cf "$OUTPUT" .

echo "  Firmware package: $(du -h "$OUTPUT" | cut -f1)"

# Verify
echo
echo "=== Firmware contents ==="
tar tzf "$OUTPUT"
echo
echo "=== Done ==="
echo "Firmware ready at: $OUTPUT"
echo
echo "This pack contains: kernel, dtb, nvram, trustcache"
echo "It will boot the XNU kernel to serial console."
echo "For iOS home screen, you need a system disk (see prepare.sh header)."
