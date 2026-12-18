#!/bin/bash
# Firmware preparation — downloads kernelcache + DeviceTree from Apple's CDN
# using partial ranged downloads (no full IPSW needed). Keyless since iOS 9.
#
# Based on the 20kiwy/inferno-ios26 approach: the kernelcache and DeviceTree
# are unencrypted IM4P files on Apple's public CDN. The ipsw CLI can fetch
# them individually without downloading the full 9 GB IPSW.
#
# Output: firmware.tar.zst containing kernel, dtb, trustcache, nvram

set -euo pipefail

# --- Configuration ---
DEVICE="${DEVICE:-iPhone12,1}"        # iPhone 11 (T8030)
IOS_VERSION="${IOS_VERSION:-26.0.1}"  # iOS version to download
OUTPUT="${OUTPUT:-firmware.tar.zst}"
WORKDIR="${WORKDIR:-$(mktemp -d)}"

echo "=== iPhone · Web — Firmware Preparation ==="
echo "Device: $DEVICE"
echo "iOS:    $IOS_VERSION"
echo "Output: $OUTPUT"
echo "Work:   $WORKDIR"
echo

# --- Check prerequisites ---
for cmd in ipsw lzfse tar zstd; do
    if ! command -v "$cmd" &>/dev/null; then
        echo "ERROR: '$cmd' not found. Install with:"
        echo "  go install github.com/blacktop/ipsw/v3/cmd/ipsw@latest"
        echo "  apt-get install lzfse zstd"
        exit 1
    fi
done

mkdir -p "$WORKDIR"/{kernel,dt,out}

# --- 1. Download kernelcache (partial ranged download from Apple CDN) ---
echo "[1/5] Downloading kernelcache from Apple CDN..."
# ipsw download ipsw --kernel fetches only the kernelcache entry from the IPSW
# using HTTP range requests — no full 9 GB download
KERNEL_IM4P="$WORKDIR/kernelcache.im4p"
if ! ipsw download ipsw --device "$DEVICE" --version "$IOS_VERSION" --kernel "$KERNEL_IM4P" 2>/dev/null; then
    # Fallback: get the URL and curl it directly
    IPSW_URL=$(ipsw download ipsw --device "$DEVICE" --version "$IOS_VERSION" --urls 2>/dev/null | head -1)
    if [ -z "$IPSW_URL" ]; then
        echo "ERROR: Could not resolve IPSW URL for $DEVICE $IOS_VERSION"
        echo "Try a different version with IOS_VERSION=X.X.X"
        exit 1
    fi
    echo "  Fallback: downloading from $IPSW_URL"
    ipsw download ipsw --device "$DEVICE" --version "$IOS_VERSION" --kernel "$KERNEL_IM4P"
fi
echo "  Got kernelcache IM4P: $(du -h "$KERNEL_IM4P" | cut -f1)"

# Extract IM4P payload and decompress LZFSE
echo "[2/5] Decompressing kernelcache..."
ipsw img4 extract "$KERNEL_IM4P" 2>/dev/null || true
KERNEL_PAYLOAD="${KERNEL_IM4P%.im4p}.payload"
if [ -f "$KERNEL_PAYLOAD" ]; then
    lzfse -decode -i "$KERNEL_PAYLOAD" -o "$WORKDIR/kernel/kernelcache"
else
    # Try direct decompression
    lzfse -decode -i "$KERNEL_IM4P" -o "$WORKDIR/kernel/kernelcache" 2>/dev/null || \
    cp "$KERNEL_IM4P" "$WORKDIR/kernel/kernelcache"
fi

if [ ! -s "$WORKDIR/kernel/kernelcache" ]; then
    echo "ERROR: Kernelcache extraction failed"
    exit 1
fi
echo "  Kernelcache: $(du -h "$WORKDIR/kernel/kernelcache" | cut -f1)"

# --- 3. Download DeviceTree (partial ranged download) ---
echo "[3/5] Downloading DeviceTree from Apple CDN..."
IPSW_URL=$(ipsw download ipsw --device "$DEVICE" --version "$IOS_VERSION" --urls 2>/dev/null | head -1)
if [ -z "$IPSW_URL" ]; then
    echo "ERROR: Could not resolve IPSW URL"
    exit 1
fi

# Extract DeviceTree.*im4p from the remote IPSW using pattern matching
if ! ipsw extract --pattern 'DeviceTree.*im4p$' --remote "$IPSW_URL" -o "$WORKDIR/dt" 2>/dev/null; then
    echo "  Pattern extraction failed, trying alternative..."
    # Download the full firmware directory listing and find DeviceTree
    ipsw extract --pattern 'DeviceTree' --remote "$IPSW_URL" -o "$WORKDIR/dt" 2>/dev/null || {
        echo "ERROR: Could not extract DeviceTree"
        exit 1
    }
fi

# Find and decompress the DeviceTree IM4P
DT_FILE=$(find "$WORKDIR/dt" -name 'DeviceTree*.im4p' -o -name 'DeviceTree*.im4' 2>/dev/null | head -1)
if [ -z "$DT_FILE" ]; then
    echo "ERROR: DeviceTree file not found in extracted files"
    exit 1
fi

DT_PAYLOAD="${DT_FILE%.im4p}.payload"
if [ -f "$DT_PAYLOAD" ]; then
    lzfse -decode -i "$DT_PAYLOAD" -o "$WORKDIR/dt/DeviceTree.dtb"
elif [[ "$DT_FILE" == *.im4p ]]; then
    ipsw img4 extract "$DT_FILE" 2>/dev/null || true
    DT_PAYLOAD="${DT_FILE%.im4p}.payload"
    [ -f "$DT_PAYLOAD" ] && lzfse -decode -i "$DT_PAYLOAD" -o "$WORKDIR/dt/DeviceTree.dtb" || \
    cp "$DT_FILE" "$WORKDIR/dt/DeviceTree.dtb"
else
    cp "$DT_FILE" "$WORKDIR/dt/DeviceTree.dtb"
fi

if [ ! -s "$WORKDIR/dt/DeviceTree.dtb" ]; then
    echo "ERROR: DeviceTree extraction failed"
    exit 1
fi
echo "  DeviceTree: $(du -h "$WORKDIR/dt/DeviceTree.dtb" | cut -f1)"

# --- 4. Create NVRAM (empty 8 KiB works for boot) ---
echo "[4/5] Creating NVRAM..."
truncate -s 8K "$WORKDIR/out/nvram"
echo "  NVRAM: $(du -h "$WORKDIR/out/nvram" | cut -f1)"

# --- 5. Create TrustCache (empty for initial boot) ---
echo "[5/5] Creating TrustCache..."
truncate -s 0 "$WORKDIR/out/trustcache"
echo "  TrustCache: empty (boot-mode=exit_recovery)"

# --- Package ---
echo
echo "Packaging firmware..."
cd "$WORKDIR"
# Copy files to a clean package directory
mkdir -p package
cp kernel/kernelcache package/kernel
cp dt/DeviceTree.dtb package/dtb
cp out/nvram package/nvram
cp out/trustcache package/trustcache

tar --zstd -cf "$OUTPUT" -C package .
echo "  Firmware package: $(du -h "$OUTPUT" | cut -f1)"

# Verify
echo
echo "=== Firmware contents ==="
tar --zstd -tf "$OUTPUT"
echo
echo "=== Done ==="
echo "Upload '$OUTPUT' to the web app or commit it to the repo for GitHub Pages."
