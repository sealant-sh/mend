/*
 * The Linux calls a capture and a restore make. Every path below the root is one name relative to
 * an open directory, opened with O_NOFOLLOW (or O_PATH|O_NOFOLLOW), so no call follows a link and
 * none is led outside the root by a directory swapped for a symlink while it runs, and no path is
 * ever longer than one name: paths past PATH_MAX need nothing special.
 *
 * Names come as (pointer, length) and are copied into a NUL-terminated buffer; a name that is
 * empty, longer than 255 bytes, or holds a NUL or '/' is refused with -EINVAL before any call.
 * Every function returns a count, a descriptor or 0, or a negative errno.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE 1
#endif

static int name_copy(const uint8_t *p, size_t n, char out[256]) {
    if (n == 0 || n > 255) return -EINVAL;
    for (size_t i = 0; i < n; i++) {
        if (p[i] == 0 || p[i] == '/') return -EINVAL;
    }
    memcpy(out, p, n);
    out[n] = 0;
    return 0;
}

/* A path for the root: at most 4095 bytes, no NUL. */
static int path_copy(const uint8_t *p, size_t n, char out[4096]) {
    if (n == 0 || n > 4095) return -ENAMETOOLONG;
    for (size_t i = 0; i < n; i++) {
        if (p[i] == 0) return -EINVAL;
    }
    memcpy(out, p, n);
    out[n] = 0;
    return 0;
}

#define ST_LEN 13
/* st: mode, size, mtime s, mtime ns, ctime s, ctime ns, ino, dev, nlink, blocks, uid, rdev */
static void st_out(const struct stat *s, int64_t *st) {
    st[0] = (int64_t)s->st_mode;
    st[1] = (int64_t)s->st_size;
    st[2] = (int64_t)s->st_mtim.tv_sec;
    st[3] = (int64_t)s->st_mtim.tv_nsec;
    st[4] = (int64_t)s->st_ctim.tv_sec;
    st[5] = (int64_t)s->st_ctim.tv_nsec;
    st[6] = (int64_t)s->st_ino;
    st[7] = (int64_t)s->st_dev;
    st[8] = (int64_t)s->st_nlink;
    st[9] = (int64_t)s->st_blocks;
    st[10] = (int64_t)s->st_uid;
    st[11] = (int64_t)s->st_rdev;
    st[12] = (int64_t)s->st_gid;
}

/* Raises the soft limit on open descriptors to the hard one, so a deep tree keeps one open for
 * each level. Returns the soft limit now. */
int64_t cd_raise_fds(void) {
    struct rlimit r;
    if (getrlimit(RLIMIT_NOFILE, &r) != 0) return -errno;
    if (r.rlim_cur < r.rlim_max) {
        r.rlim_cur = r.rlim_max;
        setrlimit(RLIMIT_NOFILE, &r);
        getrlimit(RLIMIT_NOFILE, &r);
    }
    return r.rlim_cur > (rlim_t)INT64_MAX ? INT64_MAX : (int64_t)r.rlim_cur;
}

/* Opens a root directory by path, never through a final symlink. */
int cd_open_root(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    return fd < 0 ? -errno : fd;
}

/* Makes a root directory, 0700. */
int cd_make_root(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    return mkdir(path, 0700) == 0 ? 0 : -errno;
}

int cd_open_dir_at(int dirfd, const uint8_t *p, size_t n) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    int fd = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    return fd < 0 ? -errno : fd;
}

/* Enters a directory a restore owns: never through a symlink, and with u+rwx set first, so a
 * directory left at 0000 or 0555 by an earlier run can be written into. `p` empty: `dirfd` itself
 * by path `root`. */
int cd_enter_dir_at(int dirfd, const uint8_t *p, size_t n) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    int pfd = openat(dirfd, name, O_PATH | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
    if (pfd < 0) return -errno;
    struct stat s;
    if (fstat(pfd, &s) != 0) {
        int e = errno;
        close(pfd);
        return -e;
    }
    if (!S_ISDIR(s.st_mode)) {
        close(pfd);
        return -ENOTDIR;
    }
    if ((s.st_mode & 0700) != 0700) {
        char proc[64];
        snprintf(proc, sizeof proc, "/proc/self/fd/%d", pfd);
        if (chmod(proc, (s.st_mode & 07777) | 0700) != 0) {
            int e = errno;
            close(pfd);
            return -e;
        }
    }
    int fd = openat(pfd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    int e = errno;
    close(pfd);
    return fd < 0 ? -e : fd;
}

/* The same for the root, by path. */
int cd_enter_root(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    int pfd = open(path, O_PATH | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
    if (pfd < 0) return -errno;
    struct stat s;
    if (fstat(pfd, &s) != 0 || !S_ISDIR(s.st_mode)) {
        close(pfd);
        return -ENOTDIR;
    }
    if ((s.st_mode & 0700) != 0700) {
        char proc[64];
        snprintf(proc, sizeof proc, "/proc/self/fd/%d", pfd);
        if (chmod(proc, (s.st_mode & 07777) | 0700) != 0) {
            int e = errno;
            close(pfd);
            return -e;
        }
    }
    int fd = openat(pfd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    int e = errno;
    close(pfd);
    return fd < 0 ? -e : fd;
}

/* Opens a file to read: never through a symlink, never blocking on a fifo, without moving its
 * atime where the kernel lets us. */
int cd_open_file_at(int dirfd, const uint8_t *p, size_t n) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    int flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | O_NOCTTY;
    int fd = openat(dirfd, name, flags | O_NOATIME);
    if (fd < 0 && errno == EPERM) fd = openat(dirfd, name, flags);
    return fd < 0 ? -errno : fd;
}

int cd_lstat_at(int dirfd, const uint8_t *p, size_t n, int64_t *st, size_t len) {
    if (len < ST_LEN) return -EINVAL;
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    struct stat s;
    if (fstatat(dirfd, name, &s, AT_SYMLINK_NOFOLLOW) != 0) return -errno;
    st_out(&s, st);
    return 0;
}

int cd_fstat(int fd, int64_t *st, size_t len) {
    if (len < ST_LEN) return -EINVAL;
    struct stat s;
    if (fstat(fd, &s) != 0) return -errno;
    st_out(&s, st);
    return 0;
}

/* What getdents64 writes: the kernel's layout, which musl's headers do not name. */
struct kernel_dirent {
    uint64_t ino;
    int64_t off;
    uint16_t reclen;
    uint8_t type;
    char name[];
};

/* Lists a directory from its start into `buf` as records: a type byte (DT_*), the name's length
 * as 2 bytes big endian, the name. Leaves out "." and "..". Returns the bytes written, or -E2BIG
 * when they do not fit: the caller asks again with more room. */
int64_t cd_list(int dirfd, uint8_t *buf, size_t cap) {
    if (lseek(dirfd, 0, SEEK_SET) < 0) return -errno;
    char raw[65536] __attribute__((aligned(8)));
    size_t used = 0;
    for (;;) {
        long got = syscall(SYS_getdents64, dirfd, raw, sizeof raw);
        if (got < 0) return -errno;
        if (got == 0) break;
        long at = 0;
        while (at < got) {
            struct kernel_dirent *d = (struct kernel_dirent *)(raw + at);
            at += d->reclen;
            const char *nm = d->name;
            size_t len = strlen(nm);
            if ((len == 1 && nm[0] == '.') || (len == 2 && nm[0] == '.' && nm[1] == '.')) continue;
            if (len > 255) return -ENAMETOOLONG;
            if (used + 3 + len > cap) return -E2BIG;
            buf[used] = d->type;
            buf[used + 1] = (uint8_t)(len >> 8);
            buf[used + 2] = (uint8_t)(len & 0xff);
            memcpy(buf + used + 3, nm, len);
            used += 3 + len;
        }
    }
    return (int64_t)used;
}

/* Reads up to len bytes at off, until len or the end. */
int64_t cd_pread(int fd, uint8_t *buf, size_t len, int64_t off) {
    size_t got = 0;
    while (got < len) {
        ssize_t r = pread(fd, buf + got, len - got, off + (int64_t)got);
        if (r < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        if (r == 0) break;
        got += (size_t)r;
    }
    return (int64_t)got;
}

/* lseek with SEEK_DATA (3) or SEEK_HOLE (4). -ENXIO: no data at or after off. */
int64_t cd_seek(int fd, int64_t off, int32_t whence) {
    off_t r = lseek(fd, off, whence);
    return r < 0 ? -errno : (int64_t)r;
}

int64_t cd_readlink_at(int dirfd, const uint8_t *p, size_t n, uint8_t *buf, size_t cap) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    ssize_t got = readlinkat(dirfd, name, (char *)buf, cap);
    if (got < 0) return -errno;
    if ((size_t)got >= cap) return -ENAMETOOLONG;
    return (int64_t)got;
}

int cd_close(int fd) {
    return close(fd) == 0 ? 0 : -errno;
}

int cd_mkdir_at(int dirfd, const uint8_t *p, size_t n, uint32_t mode) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    return mkdirat(dirfd, name, (mode_t)mode) == 0 ? 0 : -errno;
}

/* Creates a new file, never one already there and never through a link. */
int cd_create_at(int dirfd, const uint8_t *p, size_t n, uint32_t mode) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    int fd = openat(dirfd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, (mode_t)mode);
    return fd < 0 ? -errno : fd;
}

int64_t cd_pwrite(int fd, const uint8_t *buf, size_t len, int64_t off) {
    size_t put = 0;
    while (put < len) {
        ssize_t r = pwrite(fd, buf + put, len - put, off + (int64_t)put);
        if (r < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        put += (size_t)r;
    }
    return (int64_t)put;
}

int cd_ftruncate(int fd, int64_t size) {
    return ftruncate(fd, size) == 0 ? 0 : -errno;
}

int cd_fchmod(int fd, uint32_t mode) {
    return fchmod(fd, (mode_t)mode) == 0 ? 0 : -errno;
}

/* Sets the mtime (and the atime to the same) of an open file or directory. */
int cd_futimens(int fd, int64_t sec, int64_t nsec) {
    struct timespec ts[2];
    ts[0].tv_sec = sec;
    ts[0].tv_nsec = nsec;
    ts[1].tv_sec = sec;
    ts[1].tv_nsec = nsec;
    return futimens(fd, ts) == 0 ? 0 : -errno;
}

/* The same for a name, never following it: for symlinks. */
int cd_utimens_at(int dirfd, const uint8_t *p, size_t n, int64_t sec, int64_t nsec) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    struct timespec ts[2];
    ts[0].tv_sec = sec;
    ts[0].tv_nsec = nsec;
    ts[1].tv_sec = sec;
    ts[1].tv_nsec = nsec;
    return utimensat(dirfd, name, ts, AT_SYMLINK_NOFOLLOW) == 0 ? 0 : -errno;
}

/* renameat within or across open directories; `noreplace` refuses to replace. */
int cd_rename_at(int from_dir, const uint8_t *a, size_t an, int to_dir, const uint8_t *b, size_t bn, int32_t noreplace) {
    char x[256], y[256];
    int r = name_copy(a, an, x);
    if (r < 0) return r;
    r = name_copy(b, bn, y);
    if (r < 0) return r;
    if (noreplace) {
        long k = syscall(SYS_renameat2, from_dir, x, to_dir, y, RENAME_NOREPLACE);
        return k == 0 ? 0 : -errno;
    }
    return renameat(from_dir, x, to_dir, y) == 0 ? 0 : -errno;
}

/* A hard link to a name, never to what a symlink points at. */
int cd_link_at(int from_dir, const uint8_t *a, size_t an, int to_dir, const uint8_t *b, size_t bn) {
    char x[256], y[256];
    int r = name_copy(a, an, x);
    if (r < 0) return r;
    r = name_copy(b, bn, y);
    if (r < 0) return r;
    return linkat(from_dir, x, to_dir, y, 0) == 0 ? 0 : -errno;
}

int cd_symlink_at(const uint8_t *t, size_t tn, int dirfd, const uint8_t *p, size_t n) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    char target[4096];
    if (tn == 0 || tn > 4095) return -EINVAL;
    for (size_t i = 0; i < tn; i++) {
        if (t[i] == 0) return -EINVAL;
    }
    memcpy(target, t, tn);
    target[tn] = 0;
    return symlinkat(target, dirfd, name) == 0 ? 0 : -errno;
}

/* unlinkat; `dir` removes an empty directory. */
int cd_unlink_at(int dirfd, const uint8_t *p, size_t n, int32_t dir) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    return unlinkat(dirfd, name, dir ? AT_REMOVEDIR : 0) == 0 ? 0 : -errno;
}

/* Gives an open file or directory its owner. */
int cd_fchown(int fd, int64_t uid, int64_t gid) {
    return fchown(fd, (uid_t)uid, (gid_t)gid) == 0 ? 0 : -errno;
}

/* The same for a name, never following it: for symlinks. */
int cd_lchown_at(int dirfd, const uint8_t *p, size_t n, int64_t uid, int64_t gid) {
    char name[256];
    int r = name_copy(p, n, name);
    if (r < 0) return r;
    return fchownat(dirfd, name, (uid_t)uid, (gid_t)gid, AT_SYMLINK_NOFOLLOW) == 0 ? 0 : -errno;
}

int cd_fsync(int fd) {
    return fsync(fd) == 0 ? 0 : -errno;
}

/* CLOCK_REALTIME in nanoseconds: the clock file times are on. */
int64_t cd_now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

int32_t cd_getpid(void) {
    return (int32_t)getpid();
}

/* The most memory this process has held, in KiB. */
int64_t cd_peak_rss_kib(void) {
    struct rusage u;
    if (getrusage(RUSAGE_SELF, &u) != 0) return -errno;
    return (int64_t)u.ru_maxrss;
}

/* Sleeps, for the slow-step switch the tests use. */
int cd_sleep_ms(int32_t ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {}
    return 0;
}

/* Opens a file of the store by path: to read (0), or to create it new for writing (1), 0600. */
int cd_open_path(const uint8_t *p, size_t n, int32_t create) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    int fd = create ? open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600)
                    : open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    return fd < 0 ? -errno : fd;
}

/* Opens a file of the store by path to write into it, never through a symlink. */
int cd_open_path_write(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    int fd = open(path, O_WRONLY | O_NOFOLLOW | O_CLOEXEC);
    return fd < 0 ? -errno : fd;
}

int cd_mkdir_path(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    if (mkdir(path, 0700) == 0) return 0;
    return -errno;
}

int cd_rename_path(const uint8_t *a, size_t an, const uint8_t *b, size_t bn) {
    char x[4096], y[4096];
    int r = path_copy(a, an, x);
    if (r < 0) return r;
    r = path_copy(b, bn, y);
    if (r < 0) return r;
    return rename(x, y) == 0 ? 0 : -errno;
}

int cd_unlink_path(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    return unlink(path) == 0 ? 0 : -errno;
}

int cd_stat_path(const uint8_t *p, size_t n, int64_t *st, size_t len) {
    if (len < ST_LEN) return -EINVAL;
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    struct stat s;
    if (lstat(path, &s) != 0) return -errno;
    st_out(&s, st);
    return 0;
}

/* fsync of a directory by path, so a rename into it lasts. */
int cd_sync_dir_path(const uint8_t *p, size_t n) {
    char path[4096];
    int r = path_copy(p, n, path);
    if (r < 0) return r;
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -errno;
    int k = fsync(fd);
    int e = errno;
    close(fd);
    return k == 0 ? 0 : -e;
}
