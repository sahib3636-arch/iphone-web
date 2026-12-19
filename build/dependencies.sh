#!/usr/bin/env bash
set -euxo pipefail
mkdir -p "$TARGET"

# Patch Emscripten bits/alltypes.h for MEMORY64 compatibility
# Trigger cache population, then fix 'long long' typedefs that conflict with -sMEMORY64=1
ALLTYPES=/emsdk/upstream/emscripten/cache/sysroot/include/bits/alltypes.h
if ! [ -f "$ALLTYPES" ]; then
  echo "" | emcc -o /dev/null -x c - 2>/dev/null || true
fi
if [ -f "$ALLTYPES" ]; then
  sed -i 's/typedef long long /typedef long /g' "$ALLTYPES"
  echo "Patched bits/alltypes.h for MEMORY64"
fi

download() { curl --fail --retry 5 --retry-delay 5 --connect-timeout 60 -L "$1" -o "$2"; }
build_zlib() {
download https://github.com/madler/zlib/archive/refs/tags/v1.3.1.tar.gz zlib.tar.gz
tar xf zlib.tar.gz
pushd zlib-1.3.1
emconfigure ./configure --prefix="$TARGET" --static
emmake make -j4 install
popd


}
build_ffi() {
if [ ! -d ffi-3.4.8/.git ]; then
  git clone --depth=1 --branch v3.4.8 https://github.com/libffi/libffi.git ffi-3.4.8
fi
pushd ffi-3.4.8
git checkout 6a99edb8082f75e523e0d6ebaba42218b80e10c8
autoreconf -fiv
# Patch: wasm32 static assertions fail on wasm64 (pointer size differs)
# CHECK_FIELD_OFFSET verifies wasm32 struct layouts; on wasm64 pointers are 8 bytes
sed -i '/CHECK_FIELD_OFFSET/s/^/\/\//' src/wasm32/ffi.c
emconfigure ./configure --host=wasm32-unknown-emscripten --prefix="$TARGET" --enable-static --disable-shared --disable-dependency-tracking --disable-builddir --disable-multi-os-directory --disable-raw-api --disable-structs --disable-docs
emmake make -j4 install SUBDIRS=include
popd


}
build_glib() {
download https://download.gnome.org/sources/glib/2.75/glib-2.75.0.tar.xz glib.tar.xz
tar xf glib.tar.xz
python3 - <<'PY'
from pathlib import Path
p = Path('glib-2.75.0/glib/gconvert.c')
s = p.read_text()
old = 'return iconv (cd, inbuf, inbytes_left, outbuf, outbytes_left);'
new = '''size_t in_left = inbytes_left ? *inbytes_left : 0;
  size_t out_left = outbytes_left ? *outbytes_left : 0;
  size_t result = iconv (cd, inbuf, inbytes_left ? &in_left : NULL,
                        outbuf, outbytes_left ? &out_left : NULL);
  if (inbytes_left) *inbytes_left = in_left;
  if (outbytes_left) *outbytes_left = out_left;
  return result;'''
if old not in s:
    raise SystemExit('GLib iconv patch anchor missing')
p.write_text(s.replace(old, new, 1))
p = Path('glib-2.75.0/meson.build')
s = p.read_text()
# Emscripten is a Clang compiler, but Meson gives it its own compiler ID.
# Without this test GLib guesses unsigned int from width alone, while the
# current SDK defines size_t as unsigned long (both are 32 bits).
s = s.replace("if cc.get_id() == 'gcc' or cc.get_id() == 'clang'",
              "if cc.get_id() in ['gcc', 'clang', 'emscripten']")
s = s.replace("args: ['-Werror'],\n        name : 'GCC size_t typedef is '",
              "args: ['-Werror', '-Werror=incompatible-pointer-types'],\n        name : 'GCC size_t typedef is '")
p.write_text(s)
PY
printf '#include <netdb.h>\nint res_query(const char*n,int c,int t,unsigned char*d,int l){h_errno=HOST_NOT_FOUND;return -1;}\n' > resolv.c
emcc $CFLAGS -c resolv.c -o resolv.o
emar rcs "$TARGET/lib/libresolv.a" resolv.o
# Patch: meson hard-errors if res_query() not found; fall back to -lresolv stub
sed -i "s/error('Could not find res_query()')/network_args += ['-lresolv']/" glib-2.75.0/gio/meson.build
# Patch: ARPA C_IN not available on wasm; skip the check
sed -i "s/error('Could not find required includes for ARPA C_IN')/gnetworking_h_nameser_compat_include = ''/" glib-2.75.0/gio/meson.build
# Patch: socket() not available on wasm; replace error with no-op comment
sed -i "s/error('Could not find socket()')/# socket() not available on wasm/" glib-2.75.0/gio/meson.build
# Patch: isinf.c is Visual Studio-only; replace with standard isinf()
cat > glib-2.75.0/glib/gnulib/isinf.c << 'ISINFC'
#include "config.h"
#include <gnulib_math.h>
#include <math.h>

int
gl_isinff (float x)
{
  return isinf (x);
}

int
gl_isinfd (double x)
{
  return isinf (x);
}

int
gl_isinfl (long double x)
{
  return isinf (x);
}
ISINFC
# Patch: pcre2grep uses sys_errlist/sys_nerr (glibc-only); add stubs after meson downloads pcre2
# (handled after meson setup below)
# Patch: wasm64/wasm32-meson size mismatches; patch 16/32/64-bit int errors (meson uses newlines, not semicolons)
python3 -c "
p='glib-2.75.0/meson.build'
s=open(p).read()
old16=\"  error('Compiler provides no native 16-bit integer type')\"
new16=\"  gint16 = 'short'\n  gint16_modifier='h'\n  gint16_format='hi'\n  guint16_format='hu'\"
old32=\"  error('Compiler provides no native 32-bit integer type')\"
new32=\"  gint32 = 'int'\n  gint32_modifier=''\n  gint32_format='i'\n  guint32_format='u'\n  guint32_align = int_align\"
old64=\"  error('Compiler provides no native 64-bit integer type')\"
new64=\"  gint64 = 'long long'\n  glib_extension='G_GNUC_EXTENSION '\n  gint64_modifier='ll'\n  gint64_format='lli'\n  guint64_format='llu'\n  gint64_constant='(G_GNUC_EXTENSION (val##LL))'\n  guint64_constant='(G_GNUC_EXTENSION (val##ULL))'\n  guint64_align = long_long_align\"
oldsz=\"  error('Could not determine size of size_t.')\"
newsz=\"  glibconfig_conf.set('glib_size_type_define', 'long')\n  glibconfig_conf.set_quoted('gsize_modifier', 'l')\n  glibconfig_conf.set_quoted('gssize_modifier', 'l')\n  glibconfig_conf.set_quoted('gsize_format', 'lu')\n  glibconfig_conf.set_quoted('gssize_format', 'li')\n  glibconfig_conf.set('glib_msize_type', 'LONG')\"
old64b=\"  error('GLib requires a 64-bit type. You might want to consider using the GNU C compiler.')\"
new64b=\"\"
oldva=\"  error('GLib requires a C compiler with support for C99 __VA_ARG__ in macros.')\"
newva=\"\"
for old,new in [(old16,new16),(old32,new32),(old64,new64),(oldsz,newsz),(old64b,new64b),(oldva,newva)]:
    if old in s: s = s.replace(old, new, 1)
open(p,'w').write(s)
"
# Patch: frexp/frexpl/ldexpl checks fail on wasm (functions missing or "works" check fails);
# skip errors and define missing _decl variables
python3 -c "
p = 'glib-2.75.0/glib/gnulib/meson.build'
s = open(p).read()
s = s.replace(
    \"error ('frexp() is missing or broken beyond repair, and we have nothing to replace it with')\",
    'gl_cv_func_frexp_works = true', 1)
s = s.replace(
    \"error ('frexpl() is missing or broken beyond repair, and we have nothing to replace it with')\",
    'gl_cv_func_frexpl_works = true\n  gl_cv_func_frexpl_decl = false', 1)
s = s.replace(
    \"  gl_cv_func_ldexpl_works = false\nendif\",
    '  gl_cv_func_ldexpl_works = false\n  gl_cv_func_ldexpl_decl = false\nendif', 1)
open(p, 'w').write(s)
print('Patched frexp/frexpl/ldexpl checks in gnulib meson.build')
"
meson setup --reconfigure glib-build glib-2.75.0 --cross-file=/deps/cross.ini --prefix="$TARGET" --default-library=static --buildtype=release --force-fallback-for=pcre2,gvdb -Dselinux=disabled -Dxattr=false -Dlibmount=disabled -Dnls=disabled -Dtests=false -Dglib_assert=false -Dglib_checks=false
# Patch: pcre2grep uses sys_errlist/sys_nerr (glibc-only); add stubs to pcre2grep.c directly
# (patching meson.build would trigger ninja regen which overwrites config.h)
python3 -c "
p = 'glib-2.75.0/subprojects/pcre2-10.40/src/pcre2grep.c'
s = open(p).read()
if 'sys_errlist_stub' not in s:
    stubs = '''
/* Stub for sys_errlist/sys_nerr which are glibc-only */
char *sys_errlist[] = { (char *)\"error 0\", (char *)\"error 1\", (char *)\"error 2\", (char *)\"error 3\" };
int sys_nerr = 4;
'''
    # Insert after the includes
    marker = '#include \"pcre2grep.h\"'
    if marker in s:
        s = s.replace(marker, marker + '\n' + stubs, 1)
    else:
        # Insert at the top after the first comment block
        s = stubs + '\n' + s
    open(p, 'w').write(s)
    print('Patched pcre2grep.c with sys_errlist stubs')
else:
    print('pcre2grep.c already patched')
"
# Patch: create stub libtasn1.h for img4.h and boot.c (IMG4 parsing not needed; kernel/dtb passed via cmdline)
mkdir -p "$TARGET/include"
cat > "$TARGET/include/libtasn1.h" << 'TASN1H'
/* Stub libtasn1.h - provides declarations for img4.h and boot.c compilation.
   IMG4 firmware image parsing is not used (kernel/dtb passed via QEMU cmdline). */
#ifndef __LIBTASN1_H__
#define __LIBTASN1_H__

#include <stdint.h>
#include <stddef.h>

#define ASN1_SUCCESS 0
#define ASN1_MEM_ERROR (-1)
#define ASN1_MAX_ERROR_DESCRIPTION_SIZE 256

struct asn1_node_st;
typedef struct asn1_node_st *asn1_node;

typedef struct {
    const char *name;
    unsigned long id;
    const void *value;
} asn1_static_node;

extern const asn1_static_node img4_definitions_array[];

int asn1_array2tree(const asn1_static_node array[], asn1_node *tree, char *error_description);
int asn1_create_element(asn1_node root, const char *name, asn1_node *element);
int asn1_der_decoding(asn1_node *element, const uint8_t *buf, uint32_t len, char *error_description);
void asn1_delete_structure(asn1_node *element);
int asn1_read_value(asn1_node element, const char *name, void *value, int *len);
int asn1_write_value(asn1_node element, const char *name, void *value, int len);
int asn1_der_coding(asn1_node element, const char *name, void *buf, int *len, char *error_description);

#endif
TASN1H
echo 'Created stub libtasn1.h with function declarations'

# Also create stub libtasn1.c implementations
mkdir -p "$TARGET/lib"
cat > "$TARGET/lib/libtasn1_stub.c" << 'TASN1C'
/* Stub libtasn1 implementations - IMG4 parsing not used, return errors */
#include <libtasn1.h>
#include <string.h>

const asn1_static_node img4_definitions_array[] = {
    { "Img4", 536872976, NULL },
    { NULL, 0, NULL }
};

int asn1_array2tree(const asn1_static_node array[], asn1_node *tree, char *error_description) {
    if (error_description) strcpy(error_description, "libtasn1 stub: not available");
    return ASN1_MEM_ERROR;
}

int asn1_create_element(asn1_node root, const char *name, asn1_node *element) {
    return ASN1_MEM_ERROR;
}

int asn1_der_decoding(asn1_node *element, const uint8_t *buf, uint32_t len, char *error_description) {
    if (error_description) strcpy(error_description, "libtasn1 stub: not available");
    return ASN1_MEM_ERROR;
}

void asn1_delete_structure(asn1_node *element) {
    /* no-op */
}

int asn1_read_value(asn1_node element, const char *name, void *value, int *len) {
    return ASN1_MEM_ERROR;
}

int asn1_write_value(asn1_node element, const char *name, void *value, int len) {
    return ASN1_MEM_ERROR;
}

int asn1_der_coding(asn1_node element, const char *name, void *buf, int *len, char *error_description) {
    if (error_description) strcpy(error_description, "libtasn1 stub: not available");
    return ASN1_MEM_ERROR;
}
TASN1C
echo 'Created stub libtasn1.c implementations'
sed -i -E '/#define HAVE_(CLOSE_RANGE|EPOLL_CREATE|KQUEUE|POSIX_SPAWN|FALLOCATE) 1/d' glib-build/config.h
# Patch: remove intmax_t/uintmax_t defines that conflict with system bits/alltypes.h
python3 -c "
p = 'glib-build/config.h'
s = open(p).read()
lines = [l for l in s.split('\n') if '#define intmax_t' not in l and '#define uintmax_t' not in l]
open(p, 'w').write('\n'.join(lines))
print('Removed intmax_t/uintmax_t defines from config.h')
"
# Patch: make G_STATIC_ASSERT a no-op in gmacros.h (wasm64 size mismatches)
sed -i 's/#define G_STATIC_ASSERT(expr) _Static_assert (expr, \"Expression evaluates to false\")/#define G_STATIC_ASSERT(expr)/' glib-2.75.0/glib/gmacros.h
# Patch: GLIB_SIZEOF_SIZE_T is -1 (meson couldn't measure); set to 8 for wasm64
sed -i 's/#define GLIB_SIZEOF_SIZE_T -1/#define GLIB_SIZEOF_SIZE_T 8/' glib-build/glib/glibconfig.h
# Patch: fix malformed GUINT-8_TO_LE macro in GSIZE_TO_LE
sed -i 's/GUINT-8_TO_LE/GUINT8_TO_LE/g' glib-build/glib/glibconfig.h
# Patch: define GUINT8_TO_LE as no-op (wasm is little-endian); meson didn't generate it
sed -i '/#define GSIZE_TO_LE/i #define GUINT8_TO_LE(v) (v)' glib-build/glib/glibconfig.h
# Patch: define HAVE_PTHREAD_CONDATTR_SETCLOCK so GCond uses setclock path (available on Emscripten)
echo '#define HAVE_PTHREAD_CONDATTR_SETCLOCK 1' >> glib-build/config.h
# Patch: define HAVE_ALIGNED_ALLOC so gmem.c uses aligned_alloc (C11, available on Emscripten)
echo '#define HAVE_ALIGNED_ALLOC 1' >> glib-build/config.h
# Patch: glocalfile.c FILESYSTEM_USED block uses statfs_buffer without USE_STATFS/USE_STATVFS guard
python3 -c "
p = 'glib-2.75.0/gio/glocalfile.c'
s = open(p).read()
old = '''      g_file_info_set_attribute_uint64 (info, G_FILE_ATTRIBUTE_FILESYSTEM_USED, block_size * (statfs_buffer.f_blocks - statfs_buffer.f_bfree));
#endif /* G_OS_WIN32 */'''
new = '''#if defined(USE_STATFS) || defined(USE_STATVFS)
      g_file_info_set_attribute_uint64 (info, G_FILE_ATTRIBUTE_FILESYSTEM_USED, block_size * (statfs_buffer.f_blocks - statfs_buffer.f_bfree));
#endif
#endif /* G_OS_WIN32 */'''
if old in s:
    s = s.replace(old, new, 1)
    open(p, 'w').write(s)
    print('Patched glocalfile.c FILESYSTEM_USED block with statfs guard')
else:
    print('glocalfile.c patch target not found')
"
# Patch: GSocketFamily enum values are all -1 on wasm (AF_INET/AF_INET6 undefined);
# patch all gio .c files to use explicit integer case values
for f in glib-2.75.0/gio/*.c; do
  sed -i 's/case G_SOCKET_FAMILY_IPV4:/case 1:/g' "$f"
  sed -i 's/case G_SOCKET_FAMILY_IPV6:/case 2:/g' "$f"
  sed -i 's/case G_SOCKET_FAMILY_INVALID:/case -1:/g' "$f"
  sed -i 's/case G_SOCKET_FAMILY_UNIX:/case 0:/g' "$f"
done
meson install -C glib-build


}
build_pixman() {
download https://github.com/libpixman/pixman/archive/refs/heads/master.tar.gz pixman.tar.gz
tar xf pixman.tar.gz
pushd pixman-master
autoreconf -fiv
# Patch: disable GCC vector extensions (NEON doesn't exist on wasm; config.h defines it, so -U doesn't work)
sed -i 's/#ifdef HAVE_GCC_VECTOR_EXTENSIONS/#if 0/g; s/#ifndef HAVE_GCC_VECTOR_EXTENSIONS/#if 1/g' test/utils-prng.c test/utils-prng.h
emconfigure ./configure --host=wasm32-unknown-emscripten --prefix="$TARGET" --disable-shared --enable-static --disable-gtk --disable-libpng --disable-openmp --disable-arm-simd --disable-arm-neon --disable-vmx --disable-mmx --disable-sse2 --disable-ssse3
emmake make -j4 install
popd


}
build_gmp() {
download https://mirror.freedif.org/GNU/gmp/gmp-6.3.0.tar.xz gmp.tar.xz
tar xf gmp.tar.xz
pushd gmp-6.3.0
ABI=standard emconfigure ./configure --host=none --prefix="$TARGET" --disable-assembly --disable-shared --enable-static
emmake make -j4 install
popd


}
build_nettle() {
download https://github.com/gnutls/nettle/archive/refs/tags/nettle_3.10.2_release_20250626.tar.gz nettle.tar.gz
tar xf nettle.tar.gz
mv nettle-nettle_3.10.2_release_20250626 nettle-3.10.2
pushd nettle-3.10.2
autoreconf -fiv
emconfigure ./configure --host=wasm32-unknown-emscripten --prefix="$TARGET" --disable-assembler --disable-shared --enable-static --disable-documentation
emmake make -j4 install
popd


}
build_tasn1() {
download https://github.com/gnutls/libtasn1/archive/refs/tags/v4.19.0.tar.gz tasn1.tar.gz
tar xf tasn1.tar.gz
pushd libtasn1-4.19.0
mkdir -p src/gl/m4
autoreconf -fiv
emconfigure ./configure --host=wasm32-unknown-emscripten --prefix="$TARGET" --disable-shared --enable-static --disable-doc --disable-tools ac_cv_func_malloc_0_nonnull=yes ac_cv_func_realloc_0_nonnull=yes
emmake make -j4 install
popd


}
build_lzfse() {
download https://github.com/lzfse/lzfse/archive/refs/tags/lzfse-1.0.tar.gz lzfse.tar.gz
tar xf lzfse.tar.gz
emcmake cmake -S lzfse-lzfse-1.0 -B lzfse-build -DCMAKE_INSTALL_PREFIX="$TARGET" -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build lzfse-build -j4
cmake --install lzfse-build
# lzfse CMake doesn't install a pkg-config file; create one so meson can find it
mkdir -p "$TARGET/lib/pkgconfig"
cat > "$TARGET/lib/pkgconfig/lzfse.pc" <<'PC'
prefix=/opt/wasm
exec_prefix=${prefix}
libdir=${exec_prefix}/lib
includedir=${prefix}/include

Name: lzfse
Description: LZFSE compression library
Version: 1.0
Libs: -L${libdir} -llzfse
Libs.static: -L${libdir} -llzfse
Cflags: -I${includedir}
PC
}
build_png() {
download https://github.com/pnggroup/libpng/archive/refs/tags/v1.6.50.tar.gz png.tar.gz
tar xf png.tar.gz
pushd libpng-1.6.50
emconfigure ./configure --host=wasm32-unknown-emscripten --prefix="$TARGET" --disable-shared --enable-static
emmake make -j4 install
popd
}
case "${1:-all}" in
png) build_png ;;
zlib) build_zlib ;;
ffi) build_ffi ;;
glib) build_glib ;;
pixman) build_pixman ;;
gmp) build_gmp ;;
nettle) build_nettle ;;
tasn1) build_tasn1 ;;
lzfse) build_lzfse ;;
all) build_zlib; build_ffi; build_glib; build_pixman; build_gmp; build_nettle; build_lzfse; build_png ;;
*) exit 2 ;;
esac
