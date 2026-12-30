/*
 * The primitives a sealed capture object needs, from OpenSSL 3's libcrypto: random bytes, X25519,
 * HMAC-SHA-256 and AES-256-GCM. Nothing here keeps state, logs or reads a file. Every call takes
 * its buffers with their lengths and returns 0 or a length on success and a negative number on
 * failure; an output that is too small is a failure, never a partial write.
 */
#define _POSIX_C_SOURCE 200809L
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>

/* `n` random bytes from OpenSSL's DRBG. */
int32_t eo_random(uint8_t *out, size_t n) {
    if (n > (size_t)INT32_MAX) return -1;
    int ok = RAND_bytes(out, (int)n);
    ERR_clear_error();
    return ok == 1 ? 0 : -1;
}

/* A new X25519 key pair: 32 bytes of private key, then 32 of public key, into out. */
int32_t eo_x25519_new(uint8_t *out, size_t cap) {
    if (cap < 64) return -1;
    EVP_PKEY *key = EVP_PKEY_Q_keygen(NULL, NULL, "X25519");
    int32_t r = -1;
    size_t plen = 32, qlen = 32;
    if (key != NULL && EVP_PKEY_get_raw_private_key(key, out, &plen) == 1 && plen == 32 &&
        EVP_PKEY_get_raw_public_key(key, out + 32, &qlen) == 1 && qlen == 32) {
        r = 0;
    }
    EVP_PKEY_free(key);
    if (r != 0) OPENSSL_cleanse(out, 64);
    ERR_clear_error();
    return r;
}

/* The public key of a 32-byte X25519 private key. */
int32_t eo_x25519_public(const uint8_t *priv, size_t plen, uint8_t *out, size_t cap) {
    if (plen != 32 || cap < 32) return -1;
    EVP_PKEY *key = EVP_PKEY_new_raw_private_key(EVP_PKEY_X25519, NULL, priv, 32);
    size_t qlen = 32;
    int32_t r = (key != NULL && EVP_PKEY_get_raw_public_key(key, out, &qlen) == 1 && qlen == 32) ? 0 : -1;
    EVP_PKEY_free(key);
    ERR_clear_error();
    return r;
}

/* X25519(priv, pub) into out. Refuses a result of all zeros, which a low-order public key gives. */
int32_t eo_x25519(const uint8_t *priv, size_t plen, const uint8_t *pub, size_t qlen, uint8_t *out, size_t cap) {
    if (plen != 32 || qlen != 32 || cap < 32) return -1;
    EVP_PKEY *mine = EVP_PKEY_new_raw_private_key(EVP_PKEY_X25519, NULL, priv, 32);
    EVP_PKEY *theirs = EVP_PKEY_new_raw_public_key(EVP_PKEY_X25519, NULL, pub, 32);
    EVP_PKEY_CTX *ctx = mine == NULL ? NULL : EVP_PKEY_CTX_new(mine, NULL);
    size_t len = 32;
    int32_t r = -1;
    if (ctx != NULL && theirs != NULL && EVP_PKEY_derive_init(ctx) == 1 && EVP_PKEY_derive_set_peer(ctx, theirs) == 1 &&
        EVP_PKEY_derive(ctx, out, &len) == 1 && len == 32) {
        uint8_t any = 0;
        for (size_t i = 0; i < 32; i++) any |= out[i];
        r = any != 0 ? 0 : -1;
    }
    if (r != 0) OPENSSL_cleanse(out, 32);
    EVP_PKEY_CTX_free(ctx);
    EVP_PKEY_free(theirs);
    EVP_PKEY_free(mine);
    ERR_clear_error();
    return r;
}

/* HMAC-SHA-256 of data under key, 32 bytes into out. */
int32_t eo_hmac_sha256(const uint8_t *key, size_t klen, const uint8_t *data, size_t dlen, uint8_t *out, size_t cap) {
    if (cap < 32 || klen > (size_t)INT32_MAX) return -1;
    unsigned int len = 0;
    uint8_t *r = HMAC(EVP_sha256(), key, (int)klen, data, dlen, out, &len);
    ERR_clear_error();
    return (r != NULL && len == 32) ? 0 : -1;
}

/* AES-256-GCM: seals plain under key, a 12-byte nonce and aad, writing the ciphertext and then
 * its 16-byte tag into out. Returns the length written, plain's plus 16. */
int64_t eo_gcm_seal(const uint8_t *key, size_t klen, const uint8_t *nonce, size_t nlen, const uint8_t *aad, size_t alen,
                    const uint8_t *plain, size_t plen, uint8_t *out, size_t cap) {
    if (klen != 32 || nlen != 12 || plen > (size_t)INT32_MAX - 16 || cap < plen + 16 || alen > (size_t)INT32_MAX) return -1;
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    int len = 0, fin = 0;
    int64_t r = -1;
    if (ctx != NULL && EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, nonce) == 1 &&
        (alen == 0 || EVP_EncryptUpdate(ctx, NULL, &len, aad, (int)alen) == 1) &&
        (plen == 0 || EVP_EncryptUpdate(ctx, out, &len, plain, (int)plen) == 1) &&
        EVP_EncryptFinal_ex(ctx, out + (plen == 0 ? 0 : len), &fin) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, out + plen) == 1) {
        r = (int64_t)(plen + 16);
    }
    EVP_CIPHER_CTX_free(ctx);
    ERR_clear_error();
    return r;
}

/* AES-256-GCM: opens sealed (ciphertext then tag) under key, nonce and aad into out. Returns the
 * plaintext's length, or -2 when the tag does not verify: then out holds nothing. */
int64_t eo_gcm_open(const uint8_t *key, size_t klen, const uint8_t *nonce, size_t nlen, const uint8_t *aad, size_t alen,
                    const uint8_t *sealed, size_t slen, uint8_t *out, size_t cap) {
    if (klen != 32 || nlen != 12 || slen < 16 || slen > (size_t)INT32_MAX || alen > (size_t)INT32_MAX) return -1;
    size_t plen = slen - 16;
    if (cap < plen) return -1;
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    int len = 0, fin = 0;
    int64_t r = -1;
    uint8_t tag[16];
    memcpy(tag, sealed + plen, 16);
    if (ctx != NULL && EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, key, nonce) == 1 &&
        (alen == 0 || EVP_DecryptUpdate(ctx, NULL, &len, aad, (int)alen) == 1) &&
        (plen == 0 || EVP_DecryptUpdate(ctx, out, &len, sealed, (int)plen) == 1) &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, tag) == 1) {
        if (EVP_DecryptFinal_ex(ctx, out + (plen == 0 ? 0 : len), &fin) == 1) {
            r = (int64_t)plen;
        } else {
            OPENSSL_cleanse(out, plen);
            r = -2;
        }
    }
    EVP_CIPHER_CTX_free(ctx);
    ERR_clear_error();
    return r;
}

/* scrypt (RFC 7914) of pass under salt: cost N = 2^log_n, block size r, parallelism p, `cap` bytes
 * into out, on the calling thread. OpenSSL refuses to use more than `max_mem` bytes, so a cost the
 * caller did not mean cannot take the machine's memory. Returns 0 or -1. */
int32_t eo_scrypt(const uint8_t *pass, size_t plen, const uint8_t *salt, size_t slen, uint32_t log_n, uint32_t r,
                  uint32_t p, uint64_t max_mem, uint8_t *out, size_t cap) {
    if (plen > (size_t)INT32_MAX || slen < 8 || slen > 64 || cap < 16 || cap > 64 || log_n < 1 || log_n > 24 || r == 0 || p == 0) return -1;
    int ok = EVP_PBE_scrypt((const char *)pass, plen, salt, slen, (uint64_t)1 << log_n, r, p, max_mem, out, cap);
    ERR_clear_error();
    if (ok != 1) {
        OPENSSL_cleanse(out, cap);
        return -1;
    }
    return 0;
}

/* Whether a and b hold the same bytes, in time that depends only on their lengths. */
int32_t eo_equal(const uint8_t *a, size_t alen, const uint8_t *b, size_t blen) {
    if (alen != blen) return 0;
    return CRYPTO_memcmp(a, b, alen) == 0 ? 1 : 0;
}

/* Wipes n bytes where the compiler cannot elide it. */
void eo_cleanse(uint8_t *buf, size_t n) { OPENSSL_cleanse(buf, n); }
