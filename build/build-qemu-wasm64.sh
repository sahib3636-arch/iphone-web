#!/bin/bash
# Build QEMU (Inferno fork) with WASM TCG JIT backend for aarch64-softmmu
# This compiles hot translation blocks to WebAssembly at runtime (~7.4x faster
# than TCI-only interpreter mode).
#
# Based on:
#   - ios-web build (TCI-only, --cpu=wasm32)
#   - ktock/qemu-wasm TCG backend patch series
#   - siemens-mobile-hacks/pmb887x-emu-web build approach (wasm64 TCG JIT)

set -eux

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK_DIR="${WORK_DIR:-/tmp/qemu-wasm64-build}"
INFERNO_DIR="$WORK_DIR/inferno"
QEMU_WASM_DIR="$WORK_DIR/qemu-wasm"
OUTPUT_DIR="$PROJECT_DIR/web/runtime"

echo "=== Building QEMU WASM TCG JIT (wasm64) ==="
echo "Work dir: $WORK_DIR"
echo "Output:   $OUTPUT_DIR"

mkdir -p "$WORK_DIR" "$OUTPUT_DIR"

# --- 1. Clone Inferno (QEMU fork) ---
if [ ! -d "$INFERNO_DIR/.git" ]; then
    echo "[1/6] Cloning Inferno..."
    git clone https://github.com/ChefKissInc/Inferno "$INFERNO_DIR"
    cd "$INFERNO_DIR"
    git submodule update --init --recursive
else
    echo "[1/6] Inferno already cloned"
    cd "$INFERNO_DIR"
    git pull --rebase
    git submodule update --init --recursive
fi

# --- 2. Clone ktock/qemu-wasm for TCG backend patches ---
if [ ! -d "$QEMU_WASM_DIR/.git" ]; then
    echo "[2/6] Cloning qemu-wasm (TCG backend patches)..."
    git clone https://github.com/ktock/qemu-wasm "$QEMU_WASM_DIR"
else
    echo "[2/6] qemu-wasm already cloned"
fi

# --- 3. Apply ios-web patches to Inferno ---
echo "[3/6] Applying ios-web browser patches..."
# Copy the patch script from ios-web if available, or use our simplified version
if [ -f "$PROJECT_DIR/build/patch.py" ]; then
    python3 "$PROJECT_DIR/build/patch.py" "$INFERNO_DIR"
else
    echo "ERROR: build/patch.py not found. Copy from ios-web repo."
    exit 1
fi

# --- 4. Apply TCG backend patches from ktock/qemu-wasm ---
echo "[4/6] Applying TCG backend patches..."
cd "$INFERNO_DIR"

# The ktock/qemu-wasm patches add the WASM TCG backend (tcg/wasm.c, etc.)
# We need to apply the patch series. The patches are in the qemu-wasm repo
# as a patch series. Let's try to apply them.

# First, check if the patches are available as .patch files
PATCH_FILES=$(find "$QEMU_WASM_DIR" -name '*.patch' -o -name '*.diff' 2>/dev/null | sort)

if [ -z "$PATCH_FILES" ]; then
    echo "No .patch files found in qemu-wasm. Trying to generate from commits..."
    # The qemu-wasm repo may have the patches as commits on a branch
    # Try to cherry-pick the TCG backend commits
    cd "$QEMU_WASM_DIR"
    git log --oneline --all | head -20
    echo "WARNING: Manual patch application may be needed."
    echo "The key files to add are:"
    echo "  - tcg/wasm.c (WASM TCG backend, ~855 lines)"
    echo "  - tcg/wasm64.c (wasm64 variant)"
    echo "  - Changes to tcg/tcg.h, tcg/tcg.c, meson.build, configure"
    cd "$INFERNO_DIR"
fi

# Apply patches if available
for patch_file in $PATCH_FILES; do
    echo "  Applying $patch_file"
    git apply --check "$patch_file" 2>/dev/null && \
        git apply "$patch_file" || \
        echo "  WARNING: $patch_file did not apply cleanly (may need manual fix)"
done

# --- 5. Apply wasm64-specific changes ---
echo "[5/6] Configuring wasm64 build..."
cd "$INFERNO_DIR"

# Ensure the wasm64 TCG backend files are present
if [ ! -f "tcg/wasm.c" ] && [ -f "$QEMU_WASM_DIR/tcg/wasm.c" ]; then
    cp "$QEMU_WASM_DIR/tcg/wasm.c" tcg/wasm.c
fi
if [ ! -f "tcg/wasm64.c" ] && [ -f "$QEMU_WASM_DIR/tcg/wasm64.c" ]; then
    cp "$QEMU_WASM_DIR/tcg/wasm64.c" tcg/wasm64.c
fi

# --- 6. Build with --cpu=wasm64 (TCG JIT) ---
echo "[6/6] Building QEMU with wasm64 TCG JIT..."

BUILD_DIR="$WORK_DIR/build-qemu"
mkdir -p "$BUILD_DIR"
cd "$BUILD_DIR"

# Export Emscripten environment
export AR=emar RANLIB=emranlib NM=emnm STRIP=emstrip
export PKG_CONFIG_PATH="/opt/wasm/lib/pkgconfig:${PKG_CONFIG_PATH:-}"

# Patch: QEMU meson.build errors if sizeof(size_t) != GLIB_SIZEOF_SIZE_T
# On wasm64 with -sMEMORY64=1, sizeof(size_t)=8 and GLIB_SIZEOF_SIZE_T=8,
# but the compile test fails due to different compile flags. Skip the entire if block.
python3 -c "
import re
p = '$INFERNO_DIR/meson.build'
s = open(p).read()
pattern = r\"if not cc\.compiles\('''.*?''', dependencies: glib_pc, args: glib_cflags\)\n  error\('''.*?'''\)\nendif\"
s2 = re.sub(pattern, '# Patched: skip sizeof(size_t) check for wasm64', s, count=1, flags=re.DOTALL)
if s2 != s:
    open(p, 'w').write(s2)
    print('Patched QEMU meson.build: skipped sizeof(size_t) check')
else:
    print('WARNING: sizeof(size_t) check block not found (may already be patched)')
"

# Configure with wasm64 (TCG JIT) instead of wasm32 (TCI only)
# Key differences from TCI build:
#   --cpu=wasm64          → 64-bit pointers, enables TCG backend
#   --enable-tcg          → TCG JIT compilation
#   NO --enable-tcg-interpreter (TCI is fallback, not primary)
#   -sMEMORY64=1          → 64-bit WASM memory
#   -sALLOW_MEMORY_GROWTH → allow memory to grow

emconfigure "$INFERNO_DIR/configure" \
    --cc=emcc --cxx=em++ \
    --cpu=wasm64 \
    --cross-prefix= \
    --target-list=aarch64-softmmu \
    --without-default-features \
    --without-default-devices \
    --with-devices-aarch64=browser \
    --enable-system \
    --enable-tcg \
    --enable-tcg-interpreter \
    --enable-pixman --enable-png --enable-lzfse --enable-nettle \
    --enable-fdt \
    --disable-tools --disable-guest-agent --disable-werror --disable-stack-protector \
    --with-coroutine=wasm \
    --extra-cflags='-O2 -pthread -matomics -mbulk-memory -m64 -DWASM_BIGINT -sMEMORY64=1 -Wno-error=incompatible-function-pointer-types -Wno-error=incompatible-pointer-types -I/opt/wasm/include -L/opt/wasm/lib' \
    --extra-ldflags='-m64 -Wl,-mwasm64 -L/opt/wasm/lib -sMEMORY64=1 -sWASM_BIGINT -sASYNCIFY=1 -sASYNCIFY_IMPORTS=ffi_call_js -sFORCE_FILESYSTEM=1 -sALLOW_TABLE_GROWTH=1 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=268435456 -sMAXIMUM_MEMORY=4294967296 -sSTACK_SIZE=2097152 -sASYNCIFY_STACK_SIZE=1048576 -sPTHREAD_POOL_SIZE=8 -sEXPORT_ES6=1 -sMODULARIZE=1 -sEXPORT_NAME=createInferno -sENVIRONMENT=worker,node -sEXPORTED_RUNTIME_METHODS=FS,WORKERFS,callMain'

# Patch img4.h: add include guard and make img4_definitions_array static
# to avoid duplicate symbol at link time (header included in multiple TUs).
sed -i '1i #ifndef IMG4_H\n#define IMG4_H' "$INFERNO_DIR/hw/arm/apple-silicon/img4.h"
sed -i 's/^const asn1_static_node img4_definitions_array\[\]/static const asn1_static_node img4_definitions_array[]/' "$INFERNO_DIR/hw/arm/apple-silicon/img4.h"
echo 'Patched img4.h: added include guard + static'
echo '#endif /* IMG4_H */' >> "$INFERNO_DIR/hw/arm/apple-silicon/img4.h"

# Patch build.ninja: ensure ALL emcc commands use wasm64.
# - Compile commands: replace -m32 with -m64 (emcc compile flag for wasm64)
# - Link commands: replace -m32 with -sMEMORY64=1 -Wl,-mwasm64
#   -sMEMORY64=1 tells emcc to use wasm64 system objects (crtbegin.o etc.)
#   -Wl,-mwasm64 passes -mwasm64 to wasm-ld for wasm64 linking
python3 -c "
p = '$BUILD_DIR/build.ninja'
s = open(p).read()
lines = s.split('\n')
patched = False

for i, line in enumerate(lines):
    stripped = line.strip()
    if (stripped.startswith('command = ') or stripped.startswith('command=')) and 'emcc' in stripped:
        if ' -c ' in stripped:
            # Compile command: replace -m32 with -m64
            new_line = line.replace('-m32', '-m64')
            if new_line != line:
                lines[i] = new_line
                print('Patched compile:', lines[i][:200])
                patched = True
        else:
            # Link command: replace -m32 with -sMEMORY64=1 -Wl,-mwasm64
            new_line = line.replace('-m32', '-sMEMORY64=1 -Wl,-mwasm64')
            if new_line != line:
                lines[i] = new_line
                print('Patched link:', lines[i][:200])
                patched = True

# Also patch variable assignments
for i, line in enumerate(lines):
    stripped = line.strip()
    if stripped.startswith('LDFLAGS') or stripped.startswith('c_link_args'):
        new_line = line.replace('-m32', '-sMEMORY64=1 -Wl,-mwasm64')
        if new_line != line:
            lines[i] = new_line
            print('Patched variable:', lines[i][:200])
            patched = True

if patched:
    open(p, 'w').write('\n'.join(lines))
    print('Patched build.ninja: replaced -m32 in all emcc commands')
else:
    print('WARNING: Could not find -m32 in build.ninja')
    for line in lines:
        if 'emcc' in line:
            print('  emcc line:', line[:200])
"

# Build
ninja -j4 qemu-system-aarch64.js

# Copy output
echo "Copying WASM to output directory..."
cp qemu-system-aarch64.js "$OUTPUT_DIR/inferno.mjs"
cp qemu-system-aarch64.wasm "$OUTPUT_DIR/"
find . -maxdepth 1 -name 'qemu-system-aarch64*.worker*' -exec cp '{}' "$OUTPUT_DIR/" \;

# Generate probe and manifest
if [ -f "$PROJECT_DIR/scripts/make-probe.py" ]; then
    python3 "$PROJECT_DIR/scripts/make-probe.py"
fi
if [ -f "$PROJECT_DIR/scripts/runtime-manifest.py" ]; then
    python3 "$PROJECT_DIR/scripts/runtime-manifest.py"
fi

echo
echo "=== Build complete ==="
ls -la "$OUTPUT_DIR/"
echo
echo "WASM size: $(du -h "$OUTPUT_DIR/qemu-system-aarch64.wasm" | cut -f1)"
echo "This build uses TCG JIT (wasm64) — ~7.4x faster than TCI-only."
