/*
 * The smallest OpenSSL 3 binding mend-egress needs, because tls.openssl is a TLS 1.3 client only
 * and crypto.openssl has no certificates:
 *
 * - load a workspace CA (certificate and key, checked to match and to be a CA);
 * - mint a leaf for one host name, signed by that CA, and serve TLS with it;
 * - open a client connection that verifies the server's chain against a PEM bundle of roots and
 *   its host name (SAN only, no partial wildcards, no subject fallback).
 *
 * Every connection runs over memory BIOs: OpenSSL never touches a socket, never blocks and never
 * reads a file or openssl.cnf. The caller moves ciphertext in and out. Handles are pointers
 * passed as uint64_t, 0 meaning failure. Nothing here logs.
 */
#define _POSIX_C_SOURCE 200809L
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include <arpa/inet.h>

#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>

#if OPENSSL_VERSION_NUMBER < 0x30000000L
#error "ossl needs OpenSSL 3.0 or newer"
#endif

typedef struct {
    X509 *cert;
    EVP_PKEY *key;
    EVP_PKEY *leaf_key;
} eo_ca;

typedef struct {
    SSL *ssl;
    BIO *rbio; /* ciphertext from the peer, written by the caller */
    BIO *wbio; /* ciphertext for the peer, read by the caller */
    int server;
    int failed;
} eo_conn;

static int inited = 0;

static void init_once(void) {
    if (!inited) {
        OPENSSL_init_ssl(OPENSSL_INIT_NO_LOAD_CONFIG | OPENSSL_INIT_LOAD_SSL_STRINGS, NULL);
        inited = 1;
    }
}

static int no_password(char *buf, int size, int rwflag, void *u) {
    (void)buf;
    (void)size;
    (void)rwflag;
    (void)u;
    return 0;
}

/* A host name the shim will put in a certificate or a verify parameter: 1-253 bytes of
 * [A-Za-z0-9._-], or an IP literal. Anything else is refused here as well as in Blood. */
static int host_ok(const uint8_t *h, size_t n) {
    if (n == 0 || n > 253) return 0;
    for (size_t i = 0; i < n; i++) {
        uint8_t b = h[i];
        int ok = (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') ||
                 b == '.' || b == '-' || b == '_' || b == ':';
        if (!ok) return 0;
    }
    return 1;
}

/* Copies h into a NUL-terminated buffer of 256 bytes. */
static int host_copy(const uint8_t *h, size_t n, char out[256]) {
    if (!host_ok(h, n)) return 0;
    memcpy(out, h, n);
    out[n] = 0;
    return 1;
}

static int is_ip(const char *host, unsigned char addr[16], int *len) {
    if (inet_pton(AF_INET, host, addr) == 1) {
        *len = 4;
        return 1;
    }
    if (inet_pton(AF_INET6, host, addr) == 1) {
        *len = 16;
        return 1;
    }
    return 0;
}

static X509 *read_cert(const uint8_t *pem, size_t n) {
    BIO *b = BIO_new_mem_buf(pem, (int)n);
    if (b == NULL) return NULL;
    X509 *x = PEM_read_bio_X509(b, NULL, no_password, NULL);
    BIO_free(b);
    return x;
}

static EVP_PKEY *read_key(const uint8_t *pem, size_t n) {
    BIO *b = BIO_new_mem_buf(pem, (int)n);
    if (b == NULL) return NULL;
    EVP_PKEY *k = PEM_read_bio_PrivateKey(b, NULL, no_password, NULL);
    BIO_free(b);
    return k;
}

static const EVP_MD *md_for(EVP_PKEY *key) {
    int id = EVP_PKEY_get_base_id(key);
    if (id == EVP_PKEY_ED25519 || id == EVP_PKEY_ED448) return NULL;
    return EVP_sha256();
}

static int add_ext(X509 *x, X509 *issuer, int nid, const char *value) {
    X509V3_CTX ctx;
    X509V3_set_ctx_nodb(&ctx);
    X509V3_set_ctx(&ctx, issuer, x, NULL, NULL, 0);
    X509_EXTENSION *ext = X509V3_EXT_conf_nid(NULL, &ctx, nid, value);
    if (ext == NULL) return 0;
    int ok = X509_add_ext(x, ext, -1);
    X509_EXTENSION_free(ext);
    return ok;
}

/* The subjectAltName for one host, built as a GENERAL_NAME so nothing in the name is parsed. */
static int add_san(X509 *x, const char *host, int critical) {
    GENERAL_NAMES *names = sk_GENERAL_NAME_new_null();
    GENERAL_NAME *gn = GENERAL_NAME_new();
    if (names == NULL || gn == NULL) goto fail;
    unsigned char addr[16];
    int alen = 0;
    if (is_ip(host, addr, &alen)) {
        ASN1_OCTET_STRING *ip = ASN1_OCTET_STRING_new();
        if (ip == NULL || !ASN1_OCTET_STRING_set(ip, addr, alen)) {
            ASN1_OCTET_STRING_free(ip);
            goto fail;
        }
        GENERAL_NAME_set0_value(gn, GEN_IPADD, ip);
    } else {
        ASN1_IA5STRING *dns = ASN1_IA5STRING_new();
        if (dns == NULL || !ASN1_STRING_set(dns, host, (int)strlen(host))) {
            ASN1_IA5STRING_free(dns);
            goto fail;
        }
        GENERAL_NAME_set0_value(gn, GEN_DNS, dns);
    }
    if (!sk_GENERAL_NAME_push(names, gn)) goto fail;
    gn = NULL;
    int ok = X509_add1_ext_i2d(x, NID_subject_alt_name, names, critical, 0);
    GENERAL_NAMES_free(names);
    return ok == 1;
fail:
    GENERAL_NAME_free(gn);
    GENERAL_NAMES_free(names);
    return 0;
}

static int set_serial(X509 *x) {
    unsigned char raw[16];
    if (RAND_bytes(raw, sizeof raw) != 1) return 0;
    raw[0] &= 0x7f;
    raw[0] |= 0x01;
    BIGNUM *bn = BN_bin2bn(raw, sizeof raw, NULL);
    if (bn == NULL) return 0;
    int ok = BN_to_ASN1_INTEGER(bn, X509_get_serialNumber(x)) != NULL;
    BN_free(bn);
    return ok;
}

/* A leaf for `host`, valid from an hour ago for `days` days (negative: already expired). */
static X509 *mint(X509 *issuer, EVP_PKEY *issuer_key, EVP_PKEY *leaf_key, const char *host, int days) {
    X509 *x = X509_new();
    if (x == NULL) return NULL;
    long from = -3600;
    long to = (long)days * 86400L;
    if (days < 0) {
        from = (long)days * 86400L * 2;
    }
    X509_NAME *name = X509_NAME_new();
    /* A common name holds 64 characters. A longer host is named by its subjectAltName alone, which
     * is then critical (RFC 5280 section 4.2.1.6). */
    int named = strlen(host) <= 64;
    if (!X509_set_version(x, 2) || !set_serial(x) || name == NULL ||
        (named && !X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC, (const unsigned char *)host, -1, -1, 0)) ||
        !X509_set_subject_name(x, name) || !X509_set_issuer_name(x, X509_get_subject_name(issuer)) ||
        X509_gmtime_adj(X509_getm_notBefore(x), from) == NULL ||
        X509_gmtime_adj(X509_getm_notAfter(x), to) == NULL || !X509_set_pubkey(x, leaf_key) ||
        !add_ext(x, issuer, NID_basic_constraints, "critical,CA:FALSE") ||
        !add_ext(x, issuer, NID_key_usage, "critical,digitalSignature,keyEncipherment") ||
        !add_ext(x, issuer, NID_ext_key_usage, "serverAuth") ||
        !add_ext(x, issuer, NID_subject_key_identifier, "hash") ||
        !add_ext(x, issuer, NID_authority_key_identifier, "keyid") || !add_san(x, host, !named) ||
        X509_sign(x, issuer_key, md_for(issuer_key)) <= 0) {
        X509_NAME_free(name);
        X509_free(x);
        return NULL;
    }
    X509_NAME_free(name);
    return x;
}

static EVP_PKEY *new_key(void) { return EVP_EC_gen("P-256"); }

/* Whether `leaf` chains to `ca` and names `host`. */
static int verifies(X509 *ca, X509 *leaf, const char *host) {
    X509_STORE *store = X509_STORE_new();
    X509_STORE_CTX *ctx = X509_STORE_CTX_new();
    int ok = 0;
    if (store != NULL && ctx != NULL && X509_STORE_add_cert(store, ca) == 1 &&
        X509_STORE_CTX_init(ctx, store, leaf, NULL) == 1) {
        X509_VERIFY_PARAM *p = X509_STORE_CTX_get0_param(ctx);
        X509_VERIFY_PARAM_set_hostflags(p, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS | X509_CHECK_FLAG_NEVER_CHECK_SUBJECT);
        X509_VERIFY_PARAM_set_purpose(p, X509_PURPOSE_SSL_SERVER);
        if (X509_VERIFY_PARAM_set1_host(p, host, 0) == 1) ok = X509_verify_cert(ctx) == 1;
    }
    X509_STORE_CTX_free(ctx);
    X509_STORE_free(store);
    return ok;
}

static void ca_free(eo_ca *ca) {
    if (ca == NULL) return;
    X509_free(ca->cert);
    EVP_PKEY_free(ca->key);
    EVP_PKEY_free(ca->leaf_key);
    OPENSSL_free(ca);
}

/* Loads a CA. Refuses a key that is not the certificate's, a certificate that is not a CA, an
 * encrypted key, and a CA whose minted leaf does not verify against it. */
uint64_t eo_ca_load(const uint8_t *cert, size_t clen, const uint8_t *key, size_t klen) {
    init_once();
    if (clen == 0 || klen == 0 || clen > (1u << 20) || klen > (1u << 20)) return 0;
    eo_ca *ca = OPENSSL_zalloc(sizeof *ca);
    if (ca == NULL) return 0;
    ca->cert = read_cert(cert, clen);
    ca->key = read_key(key, klen);
    if (ca->cert == NULL || ca->key == NULL || X509_check_private_key(ca->cert, ca->key) != 1 ||
        X509_check_ca(ca->cert) != 1) {
        ca_free(ca);
        ERR_clear_error();
        return 0;
    }
    ca->leaf_key = new_key();
    X509 *probe = ca->leaf_key == NULL ? NULL : mint(ca->cert, ca->key, ca->leaf_key, "mend-selftest.invalid", 7);
    int ok = probe != NULL && verifies(ca->cert, probe, "mend-selftest.invalid");
    X509_free(probe);
    ERR_clear_error();
    if (!ok) {
        ca_free(ca);
        return 0;
    }
    return (uint64_t)(uintptr_t)ca;
}

void eo_ca_free(uint64_t h) { ca_free((eo_ca *)(uintptr_t)h); }

/* Whether `der` (one certificate, DER) has the same public key as the CA: the proxy refuses a
 * CA its upstream roots would trust. Returns 1, 0, or -1 on a bad handle. */
int32_t eo_ca_in_roots(uint64_t h, const uint8_t *pem, size_t n) {
    eo_ca *ca = (eo_ca *)(uintptr_t)h;
    if (ca == NULL) return -1;
    BIO *b = BIO_new_mem_buf(pem, (int)n);
    if (b == NULL) return -1;
    STACK_OF(X509_INFO) *infos = PEM_X509_INFO_read_bio(b, NULL, no_password, NULL);
    BIO_free(b);
    int found = 0;
    EVP_PKEY *mine = X509_get0_pubkey(ca->cert);
    for (int i = 0; infos != NULL && i < sk_X509_INFO_num(infos); i++) {
        X509_INFO *info = sk_X509_INFO_value(infos, i);
        if (info->x509 != NULL && mine != NULL && EVP_PKEY_eq(X509_get0_pubkey(info->x509), mine) == 1) found = 1;
    }
    sk_X509_INFO_pop_free(infos, X509_INFO_free);
    ERR_clear_error();
    return found;
}

static int alpn_select(SSL *ssl, const unsigned char **out, unsigned char *outlen, const unsigned char *in,
                       unsigned int inlen, void *arg) {
    (void)ssl;
    (void)arg;
    static const unsigned char want[] = {8, 'h', 't', 't', 'p', '/', '1', '.', '1'};
    unsigned char *sel = NULL;
    if (SSL_select_next_proto(&sel, outlen, want, sizeof want, in, inlen) == OPENSSL_NPN_NEGOTIATED) {
        *out = sel;
        return SSL_TLSEXT_ERR_OK;
    }
    /* No HTTP/1.1 on offer (h2 only): answer without ALPN; the proxy speaks HTTP/1.1. */
    return SSL_TLSEXT_ERR_NOACK;
}

static SSL_CTX *server_ctx_with(X509 *leaf, EVP_PKEY *key, X509 *chain) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    if (ctx == NULL) return NULL;
    SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);
    SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET | SSL_OP_NO_RENEGOTIATION | SSL_OP_NO_COMPRESSION |
                                 SSL_OP_CIPHER_SERVER_PREFERENCE);
    SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_alpn_select_cb(ctx, alpn_select, NULL);
    if (SSL_CTX_use_certificate(ctx, leaf) != 1 || SSL_CTX_use_PrivateKey(ctx, key) != 1 ||
        SSL_CTX_check_private_key(ctx) != 1 || (chain != NULL && SSL_CTX_add1_chain_cert(ctx, chain) != 1)) {
        SSL_CTX_free(ctx);
        return NULL;
    }
    return ctx;
}

/* A server context presenting a fresh leaf for exactly `host`, signed by the CA. */
uint64_t eo_server_ctx(uint64_t h, const uint8_t *host, size_t n) {
    eo_ca *ca = (eo_ca *)(uintptr_t)h;
    char name[256];
    if (ca == NULL || !host_copy(host, n, name)) return 0;
    X509 *leaf = mint(ca->cert, ca->key, ca->leaf_key, name, 7);
    if (leaf == NULL) {
        ERR_clear_error();
        return 0;
    }
    SSL_CTX *ctx = server_ctx_with(leaf, ca->leaf_key, ca->cert);
    X509_free(leaf);
    ERR_clear_error();
    return (uint64_t)(uintptr_t)ctx;
}

/* A server context from a certificate and key in PEM, for test servers standing in for hosts. */
uint64_t eo_server_ctx_pem(const uint8_t *cert, size_t clen, const uint8_t *key, size_t klen) {
    init_once();
    X509 *x = read_cert(cert, clen);
    EVP_PKEY *k = read_key(key, klen);
    SSL_CTX *ctx = (x == NULL || k == NULL) ? NULL : server_ctx_with(x, k, NULL);
    X509_free(x);
    EVP_PKEY_free(k);
    ERR_clear_error();
    return (uint64_t)(uintptr_t)ctx;
}

/* A client context trusting only the certificates in `roots` (PEM). The number of roots it
 * loaded goes to *count; no roots is a failure. */
uint64_t eo_client_ctx(const uint8_t *roots, size_t n, int64_t *count) {
    init_once();
    *count = 0;
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (ctx == NULL) return 0;
    SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);
    SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET | SSL_OP_NO_RENEGOTIATION | SSL_OP_NO_COMPRESSION);
    SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    X509_STORE *store = SSL_CTX_get_cert_store(ctx);
    BIO *b = BIO_new_mem_buf(roots, (int)n);
    STACK_OF(X509_INFO) *infos = b == NULL ? NULL : PEM_X509_INFO_read_bio(b, NULL, no_password, NULL);
    BIO_free(b);
    int64_t loaded = 0;
    for (int i = 0; infos != NULL && i < sk_X509_INFO_num(infos); i++) {
        X509_INFO *info = sk_X509_INFO_value(infos, i);
        if (info->x509 != NULL && X509_STORE_add_cert(store, info->x509) == 1) loaded++;
    }
    sk_X509_INFO_pop_free(infos, X509_INFO_free);
    ERR_clear_error();
    if (loaded == 0) {
        SSL_CTX_free(ctx);
        return 0;
    }
    *count = loaded;
    return (uint64_t)(uintptr_t)ctx;
}

void eo_ctx_free(uint64_t h) { SSL_CTX_free((SSL_CTX *)(uintptr_t)h); }

static void conn_free(eo_conn *c) {
    if (c == NULL) return;
    SSL_free(c->ssl); /* frees both BIOs */
    OPENSSL_free(c);
}

/* A connection on `ctx`. A client names `host` in SNI (unless it is an IP literal) and checks
 * it against the server's certificate. */
uint64_t eo_conn_new(uint64_t ctxh, int32_t server, const uint8_t *host, size_t n) {
    SSL_CTX *ctx = (SSL_CTX *)(uintptr_t)ctxh;
    if (ctx == NULL) return 0;
    eo_conn *c = OPENSSL_zalloc(sizeof *c);
    if (c == NULL) return 0;
    c->server = server != 0;
    c->ssl = SSL_new(ctx);
    c->rbio = BIO_new(BIO_s_mem());
    c->wbio = BIO_new(BIO_s_mem());
    if (c->ssl == NULL || c->rbio == NULL || c->wbio == NULL) {
        BIO_free(c->rbio);
        BIO_free(c->wbio);
        SSL_free(c->ssl);
        OPENSSL_free(c);
        return 0;
    }
    BIO_set_mem_eof_return(c->rbio, -1);
    BIO_set_mem_eof_return(c->wbio, -1);
    SSL_set_bio(c->ssl, c->rbio, c->wbio);
    if (c->server) {
        SSL_set_accept_state(c->ssl);
    } else {
        char name[256];
        unsigned char addr[16];
        int alen = 0;
        static const unsigned char alpn[] = {8, 'h', 't', 't', 'p', '/', '1', '.', '1'};
        if (!host_copy(host, n, name)) {
            conn_free(c);
            return 0;
        }
        X509_VERIFY_PARAM *p = SSL_get0_param(c->ssl);
        X509_VERIFY_PARAM_set_hostflags(p, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS | X509_CHECK_FLAG_NEVER_CHECK_SUBJECT);
        int ok;
        if (is_ip(name, addr, &alen)) {
            ok = X509_VERIFY_PARAM_set1_ip(p, addr, (size_t)alen) == 1;
        } else {
            ok = SSL_set_tlsext_host_name(c->ssl, name) == 1 && X509_VERIFY_PARAM_set1_host(p, name, 0) == 1;
        }
        if (!ok || SSL_set_alpn_protos(c->ssl, alpn, sizeof alpn) != 0) {
            conn_free(c);
            ERR_clear_error();
            return 0;
        }
        SSL_set_connect_state(c->ssl);
    }
    return (uint64_t)(uintptr_t)c;
}

void eo_conn_free(uint64_t h) { conn_free((eo_conn *)(uintptr_t)h); }

/* Ciphertext from the peer. Returns the bytes taken (all of them), or -1. */
int64_t eo_conn_feed(uint64_t h, const uint8_t *buf, size_t n) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || n > (1u << 30)) return -1;
    if (n == 0) return 0;
    int w = BIO_write(c->rbio, buf, (int)n);
    return w < 0 ? -1 : (int64_t)w;
}

/* Up to `cap` bytes of ciphertext for the peer. Returns how many, 0 when there are none. */
int64_t eo_conn_take(uint64_t h, uint8_t *out, size_t cap) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL) return -1;
    if (cap == 0 || BIO_ctrl_pending(c->wbio) == 0) return 0;
    if (cap > (1u << 30)) cap = 1u << 30;
    int r = BIO_read(c->wbio, out, (int)cap);
    return r < 0 ? 0 : (int64_t)r;
}

int64_t eo_conn_pending(uint64_t h) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL) return -1;
    return (int64_t)BIO_ctrl_pending(c->wbio);
}

/* 1: done, 0: wants more bytes from the peer, -1: failed. */
int32_t eo_conn_handshake(uint64_t h) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || c->failed) return -1;
    int r = SSL_do_handshake(c->ssl);
    if (r == 1) return 1;
    int e = SSL_get_error(c->ssl, r);
    if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) return 0;
    c->failed = 1;
    ERR_clear_error();
    return -1;
}

/* Plaintext from the peer: n > 0 bytes, -1 needs more ciphertext, -2 the peer closed cleanly,
 * -3 failed. */
int64_t eo_conn_read(uint64_t h, uint8_t *out, size_t cap) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || c->failed || cap == 0) return -3;
    size_t got = 0;
    if (SSL_read_ex(c->ssl, out, cap, &got) == 1) return (int64_t)got;
    int e = SSL_get_error(c->ssl, 0);
    if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) return -1;
    if (e == SSL_ERROR_ZERO_RETURN) return -2;
    c->failed = 1;
    ERR_clear_error();
    return -3;
}

/* Seals plaintext. Returns the bytes taken (all of them) or -3. */
int64_t eo_conn_write(uint64_t h, const uint8_t *buf, size_t n) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || c->failed) return -3;
    if (n == 0) return 0;
    size_t done = 0;
    if (SSL_write_ex(c->ssl, buf, n, &done) == 1) return (int64_t)done;
    c->failed = 1;
    ERR_clear_error();
    return -3;
}

void eo_conn_close_notify(uint64_t h) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || c->failed) return;
    (void)SSL_shutdown(c->ssl);
    ERR_clear_error();
}

/* The certificate verify result (X509_V_OK is 0) of a client connection. */
int64_t eo_conn_verify(uint64_t h) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL) return -1;
    return (int64_t)SSL_get_verify_result(c->ssl);
}

/* The SNI OpenSSL read from the client, into out. Returns its length, 0 when none. */
int64_t eo_conn_sni(uint64_t h, uint8_t *out, size_t cap) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL || !c->server) return -1;
    const char *name = SSL_get_servername(c->ssl, TLSEXT_NAMETYPE_host_name);
    if (name == NULL) return 0;
    size_t n = strlen(name);
    if (n > cap) return -1;
    memcpy(out, name, n);
    return (int64_t)n;
}

/* 1 when ALPN chose http/1.1 or nothing was negotiated, 0 for anything else. */
int32_t eo_conn_http1(uint64_t h) {
    eo_conn *c = (eo_conn *)(uintptr_t)h;
    if (c == NULL) return 0;
    const unsigned char *p = NULL;
    unsigned int n = 0;
    SSL_get0_alpn_selected(c->ssl, &p, &n);
    if (n == 0) return 1;
    return n == 8 && memcmp(p, "http/1.1", 8) == 0;
}

static int64_t put_pem(BIO *mem, uint8_t *out, size_t cap) {
    char *data = NULL;
    long n = BIO_get_mem_data(mem, &data);
    if (n <= 0 || (size_t)n > cap) return -1;
    memcpy(out, data, (size_t)n);
    return (int64_t)n;
}

/* A new self-signed CA named `cn`: its certificate then its key, in PEM, into out. For tests and
 * for the node, which makes one CA per workspace. Returns the length or -1. */
int64_t eo_make_ca(const uint8_t *cn, size_t n, uint8_t *out, size_t cap) {
    init_once();
    char name[256];
    if (!host_copy(cn, n, name)) return -1;
    EVP_PKEY *key = new_key();
    X509 *x = X509_new();
    X509_NAME *subject = X509_NAME_new();
    BIO *mem = BIO_new(BIO_s_mem());
    int64_t r = -1;
    if (key != NULL && x != NULL && subject != NULL && mem != NULL && X509_set_version(x, 2) && set_serial(x) &&
        X509_NAME_add_entry_by_txt(subject, "CN", MBSTRING_ASC, (const unsigned char *)name, -1, -1, 0) &&
        X509_set_subject_name(x, subject) && X509_set_issuer_name(x, subject) &&
        X509_gmtime_adj(X509_getm_notBefore(x), -3600) != NULL &&
        X509_gmtime_adj(X509_getm_notAfter(x), 365L * 86400L) != NULL && X509_set_pubkey(x, key) &&
        add_ext(x, x, NID_basic_constraints, "critical,CA:TRUE") &&
        add_ext(x, x, NID_key_usage, "critical,keyCertSign,cRLSign") &&
        add_ext(x, x, NID_subject_key_identifier, "hash") && X509_sign(x, key, EVP_sha256()) > 0 &&
        PEM_write_bio_X509(mem, x) == 1 && PEM_write_bio_PrivateKey(mem, key, NULL, NULL, 0, NULL, NULL) == 1) {
        r = put_pem(mem, out, cap);
    }
    BIO_free(mem);
    X509_NAME_free(subject);
    X509_free(x);
    EVP_PKEY_free(key);
    ERR_clear_error();
    return r;
}

/* A leaf for `host` with a key of its own, signed by the CA, valid `days` days (negative: expired):
 * its certificate then its key, in PEM, into out. For test servers. Returns the length or -1. */
int64_t eo_issue(uint64_t h, const uint8_t *host, size_t n, int32_t days, uint8_t *out, size_t cap) {
    eo_ca *ca = (eo_ca *)(uintptr_t)h;
    char name[256];
    if (ca == NULL || !host_copy(host, n, name)) return -1;
    EVP_PKEY *key = new_key();
    X509 *leaf = key == NULL ? NULL : mint(ca->cert, ca->key, key, name, days);
    BIO *mem = BIO_new(BIO_s_mem());
    int64_t r = -1;
    if (leaf != NULL && mem != NULL && PEM_write_bio_X509(mem, leaf) == 1 &&
        PEM_write_bio_PrivateKey(mem, key, NULL, NULL, 0, NULL, NULL) == 1) {
        r = put_pem(mem, out, cap);
    }
    BIO_free(mem);
    X509_free(leaf);
    EVP_PKEY_free(key);
    ERR_clear_error();
    return r;
}
