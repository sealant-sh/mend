// What a machine says of itself to its server, and a private file written without the umask.
// Behind `linux.Sys`. Each returns a value or -errno.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/utsname.h>
#include <unistd.h>

static int neg_m(void) { return errno > 0 ? -errno : -EIO; }

static const char *cstr_m(const uint8_t *p, size_t n) {
    if (p == NULL || n == 0 || p[n - 1] != 0) return NULL;
    return (const char *)p;
}

// The bytes free to this user on the filesystem that holds `path`.
int64_t lx_disk_free(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr_m(path_b, path_n);
    if (p == NULL) return -EINVAL;
    struct statvfs v;
    if (statvfs(p, &v) < 0) return neg_m();
    return (int64_t)((uint64_t)v.f_bavail * (uint64_t)v.f_frsize);
}

// The machine's architecture, as uname says it (`x86_64`, `aarch64`), into `out`: its length.
int32_t lx_machine(uint8_t *out, size_t out_n) {
    struct utsname u;
    if (uname(&u) < 0) return neg_m();
    size_t n = strnlen(u.machine, sizeof u.machine);
    if (n > out_n) return -ENAMETOOLONG;
    memcpy(out, u.machine, n);
    return (int32_t)n;
}

// Writes `data` to `path` so that only this user can ever read it: a new file `path.tmp` made
// 0600 by open's own mode with O_EXCL and O_NOFOLLOW (whatever the umask; no other thread's umask
// is touched), synced, then renamed over `path`. A `path.tmp` left by a crash is removed first.
int32_t lx_write_private(const uint8_t *path_b, size_t path_n, const uint8_t *data, size_t data_n) {
    const char *p = cstr_m(path_b, path_n);
    if (p == NULL || path_n > 4000) return -EINVAL;
    char tmp[4096];
    snprintf(tmp, sizeof tmp, "%s.tmp", p);
    if (unlink(tmp) < 0 && errno != ENOENT) return neg_m();
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return neg_m();
    // The umask can only take bits away; this puts back none it took, and keeps it 0600.
    if (fchmod(fd, 0600) < 0) { int e = neg_m(); close(fd); unlink(tmp); return e; }
    size_t at = 0;
    while (at < data_n) {
        ssize_t w = write(fd, data + at, data_n - at);
        if (w < 0) { if (errno == EINTR) continue; int e = neg_m(); close(fd); unlink(tmp); return e; }
        at += (size_t)w;
    }
    if (fsync(fd) < 0) { int e = neg_m(); close(fd); unlink(tmp); return e; }
    if (close(fd) < 0) { int e = neg_m(); unlink(tmp); return e; }
    if (rename(tmp, p) < 0) { int e = neg_m(); unlink(tmp); return e; }
    return 0;
}

// The mode bits of `path`, not following a link: -errno when it cannot be read.
int32_t lx_file_mode(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr_m(path_b, path_n);
    if (p == NULL) return -EINVAL;
    struct stat st;
    if (lstat(p, &st) < 0) return neg_m();
    if (!S_ISREG(st.st_mode)) return -EINVAL;
    return (int32_t)(st.st_mode & 07777);
}
