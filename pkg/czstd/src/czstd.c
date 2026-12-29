/*
 * The zstd calls a capture makes, over the vendored zstd 1.5.7 in ../vendor/zstd (the release
 * tarball, SHA-256 eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3, lib/common,
 * lib/compress and lib/decompress, without the assembly and the legacy formats).
 *
 * One frame per object: its content size declared, no dictionary, no checksum (the object's key
 * is its SHA-256). A frame from anyone else is checked to be exactly that before it is
 * decompressed, and is decompressed only into a buffer of exactly the size it declares, so it
 * cannot take more memory than that. Compression contexts are kept in one list for every thread,
 * so there are only ever as many as compressed at once (each is a few MB at level 3, and a pool of
 * 32 threads each keeping its own held 200 MB); each thread keeps one decompression context.
 * Returns are a count, or a negative code from the list below.
 */
#define ZSTD_STATIC_LINKING_ONLY
#include <stddef.h>
#include <stdint.h>
#include <pthread.h>

#include "zstd.h"

#define ZS_FAILED -1      /* zstd refused */
#define ZS_NOT_ONE -2     /* not exactly one frame of exactly these bytes */
#define ZS_SKIPPABLE -3   /* a skippable frame */
#define ZS_NO_SIZE -4     /* no content size declared */
#define ZS_DICT -5        /* names a dictionary */
#define ZS_CHECKSUM -6    /* carries a checksum */
#define ZS_SIZE -7        /* decompressed to another size than declared */
#define ZS_NOMEM -8

#define SPARE_MAX 16
static pthread_mutex_t spare_lock = PTHREAD_MUTEX_INITIALIZER;
static ZSTD_CCtx *spare[SPARE_MAX];
static int spares = 0;
static _Thread_local ZSTD_DCtx *dctx = NULL;

static ZSTD_CCtx *take_cctx(void) {
    ZSTD_CCtx *c = NULL;
    pthread_mutex_lock(&spare_lock);
    if (spares > 0) c = spare[--spares];
    pthread_mutex_unlock(&spare_lock);
    return c != NULL ? c : ZSTD_createCCtx();
}

static void give_cctx(ZSTD_CCtx *c) {
    pthread_mutex_lock(&spare_lock);
    if (spares < SPARE_MAX) {
        spare[spares++] = c;
        c = NULL;
    }
    pthread_mutex_unlock(&spare_lock);
    if (c != NULL) ZSTD_freeCCtx(c);
}

int64_t zs_bound(uint64_t n) {
    size_t b = ZSTD_compressBound((size_t)n);
    if (ZSTD_isError(b)) return ZS_FAILED;
    return (int64_t)b;
}

int64_t zs_compress(const uint8_t *src, size_t n, uint8_t *dst, size_t cap, int32_t level) {
    ZSTD_CCtx *cctx = take_cctx();
    if (cctx == NULL) return ZS_NOMEM;
    int64_t out = ZS_FAILED;
    ZSTD_CCtx_reset(cctx, ZSTD_reset_session_and_parameters);
    if (!ZSTD_isError(ZSTD_CCtx_setParameter(cctx, ZSTD_c_compressionLevel, level)) &&
        !ZSTD_isError(ZSTD_CCtx_setParameter(cctx, ZSTD_c_contentSizeFlag, 1)) &&
        !ZSTD_isError(ZSTD_CCtx_setParameter(cctx, ZSTD_c_checksumFlag, 0)) &&
        !ZSTD_isError(ZSTD_CCtx_setParameter(cctx, ZSTD_c_dictIDFlag, 0))) {
        size_t r = ZSTD_compress2(cctx, dst, cap, src, n);
        if (!ZSTD_isError(r)) out = (int64_t)r;
    }
    give_cctx(cctx);
    return out;
}

/* The size a frame declares, after checking it is exactly one plain frame of exactly n bytes. */
int64_t zs_frame_size(const uint8_t *src, size_t n) {
    if (n < 4) return ZS_NOT_ONE;
    ZSTD_frameHeader h;
    size_t r = ZSTD_getFrameHeader(&h, src, n);
    if (ZSTD_isError(r) || r != 0) return ZS_NOT_ONE;
    if (h.frameType != ZSTD_frame) return ZS_SKIPPABLE;
    if (h.frameContentSize == ZSTD_CONTENTSIZE_UNKNOWN || h.frameContentSize == ZSTD_CONTENTSIZE_ERROR) return ZS_NO_SIZE;
    if (h.dictID != 0) return ZS_DICT;
    if (h.checksumFlag != 0) return ZS_CHECKSUM;
    size_t whole = ZSTD_findFrameCompressedSize(src, n);
    if (ZSTD_isError(whole) || whole != n) return ZS_NOT_ONE;
    if (h.frameContentSize > (unsigned long long)INT64_MAX) return ZS_NO_SIZE;
    return (int64_t)h.frameContentSize;
}

/* Decompresses one frame into dst, which must be exactly the size the frame declares. */
int64_t zs_decompress(const uint8_t *src, size_t n, uint8_t *dst, size_t cap) {
    int64_t declared = zs_frame_size(src, n);
    if (declared < 0) return declared;
    if ((uint64_t)declared != (uint64_t)cap) return ZS_SIZE;
    if (dctx == NULL) {
        dctx = ZSTD_createDCtx();
        if (dctx == NULL) return ZS_NOMEM;
    }
    ZSTD_DCtx_reset(dctx, ZSTD_reset_session_and_parameters);
    if (ZSTD_isError(ZSTD_DCtx_setParameter(dctx, ZSTD_d_windowLogMax, 27))) return ZS_FAILED;
    size_t r = ZSTD_decompressDCtx(dctx, dst, cap, src, n);
    if (ZSTD_isError(r)) return ZS_FAILED;
    if (r != cap) return ZS_SIZE;
    return (int64_t)r;
}
