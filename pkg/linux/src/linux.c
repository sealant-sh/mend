// Starts a microVM monitor that outlives whoever started it, as a container outlives a crashed
// Docker client. Behind `linux.Sys`. Returns a value or -errno; allocates nothing after fork.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static int neg(void) { return errno > 0 ? -errno : -EIO; }

static const char *cstr(const uint8_t *p, size_t n) {
    if (p == NULL || n == 0 || p[n - 1] != 0) return NULL;
    return (const char *)p;
}

static char **split(const uint8_t *blob, size_t len) {
    size_t count = 0;
    for (size_t i = 0; i < len; i++) if (blob[i] == 0) count++;
    char **out = calloc(count + 1, sizeof(char *));
    if (out == NULL) return NULL;
    size_t at = 0, k = 0;
    for (size_t i = 0; i < len; i++) {
        if (blob[i] == 0) {
            out[k++] = (char *)blob + at;
            at = i + 1;
        }
    }
    out[k] = NULL;
    return out;
}

static void put_all(int fd, const char *buf, size_t len) {
    while (len > 0) {
        ssize_t r = write(fd, buf, len);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return;
        buf += r;
        len -= (size_t)r;
    }
}

// Formats `n` in decimal into `out`, which holds at least 24 bytes. Returns the length.
static size_t decimal(char *out, long n) {
    char tmp[24];
    size_t k = 0;
    int minus = n < 0;
    unsigned long u = minus ? (unsigned long)(-(n + 1)) + 1 : (unsigned long)n;
    do { tmp[k++] = (char)('0' + u % 10); u /= 10; } while (u > 0);
    size_t len = 0;
    if (minus) out[len++] = '-';
    while (k > 0) out[len++] = tmp[--k];
    return len;
}

// The most the console file holds. Past it the file becomes `<console>.1`, in place of the one
// before it, and a new one starts: what a guest writes costs its host at most twice this.
#define CONSOLE_MAX (1024 * 1024)

static int open_console(const char *path) { return open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600); }

// Appends what comes from `in` to the console until every writer has closed it. It reads on when
// the file cannot be written, so a full disk never stops the monitor.
static void keep_console(int in, int out, const char *path, const char *older) {
    static char buf[16384];
    struct stat st;
    size_t held = out >= 0 && fstat(out, &st) == 0 ? (size_t)st.st_size : 0;
    for (;;) {
        ssize_t r = read(in, buf, sizeof buf);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return;
        if (held + (size_t)r > CONSOLE_MAX) {
            if (out >= 0) close(out);
            if (rename(path, older) < 0) unlink(path);
            out = open_console(path);
            held = 0;
        }
        if (out >= 0) put_all(out, buf, (size_t)r);
        held += (size_t)r;
    }
}

// Starts `argv` (NUL-separated, the program first, found by path) with environment `env`, so
// that it belongs to no process of the caller's:
//
//   caller -> forks A, waits for it.  A: a new session, forks B, exits.
//   B, the keeper, now a child of init and named `mend-keeper` (KEEPER_NAME): stdin /dev/null, every other
//   descriptor closed; writes its own pid to `exit_path`.keeper (so a test that must kill it reads
//   it there, never as the monitor's parent: an orphan's parent may be `systemd --user`); forks
//   the monitor with its stdout and stderr on a pipe, says its pid, copies
//   the pipe to `console` (at most CONSOLE_MAX, and as much before it), waits for it, and writes how it ended to `exit_path` ("exit N" or "signal N", through a new file and a rename).
//
// So a kill of the caller, or of its whole process group, leaves the monitor running, and its
// status is kept for a later caller that is not its parent. Returns the monitor's pid or -errno.
int64_t lx_spawn_monitor(const uint8_t *argv_blob, size_t argv_len, const uint8_t *env_blob, size_t env_len,
                 const uint8_t *console_b, size_t console_n, const uint8_t *exit_b, size_t exit_n) {
    const char *console = cstr(console_b, console_n), *exit_path = cstr(exit_b, exit_n);
    if (console == NULL || exit_path == NULL || exit_n + 16 > 4096 || console_n + 8 > 4096) return -EINVAL;
    char **argv = split(argv_blob, argv_len);
    char **envp = split(env_blob, env_len);
    if (argv == NULL || envp == NULL || argv[0] == NULL) {
        free(argv);
        free(envp);
        return -EINVAL;
    }
    char tmp[4096];
    memcpy(tmp, exit_path, exit_n - 1);
    memcpy(tmp + exit_n - 1, ".tmp", 5);
    char older[4096];
    memcpy(older, console, console_n - 1);
    memcpy(older + console_n - 1, ".1", 3);
    int report[2];
    if (pipe2(report, O_CLOEXEC) < 0) {
        int e = neg();
        free(argv);
        free(envp);
        return e;
    }
    pid_t a = fork();
    if (a < 0) {
        int e = neg();
        close(report[0]);
        close(report[1]);
        free(argv);
        free(envp);
        return e;
    }
    if (a == 0) {
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        for (int s = 1; s < NSIG; s++) {
            if (s != SIGKILL && s != SIGSTOP) signal(s, SIG_DFL);
        }
        setsid();
        pid_t b = fork();
        if (b != 0) _exit(b < 0 ? 1 : 0);
        // The keeper. It is a fork of its caller and never runs a program of its own, so it would keep
        // the caller's name and command line under init for as long as the monitor runs, and be
        // taken for the caller (a node) by whatever looks for one: `mend server stop` would end it,
        // and its monitor's output would have nowhere to go. Its own name tells it apart.
        prctl(PR_SET_NAME, "mend-keeper", 0, 0, 0);
        int w = report[1];
        int null_fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
        int log_fd = open_console(console);
        if (null_fd < 0 || log_fd < 0) {
            int32_t err = -errno;
            put_all(w, (const char *)&err, sizeof err);
            _exit(1);
        }
        dup2(null_fd, 0);
        dup2(log_fd, 1);
        dup2(log_fd, 2);
        // Nothing of the caller's reaches the keeper or the monitor: not its pipes, not its locks.
        int closed = 0;
        if (w > 3) closed = (int)syscall(SYS_close_range, 3U, (unsigned)w - 1, 0U);
        if (closed == 0) closed = (int)syscall(SYS_close_range, (unsigned)w + 1, ~0U, 0U);
        if (closed != 0) {
            for (int fd = 3; fd < 65536; fd++) if (fd != w) close(fd);
        }
        // Held until the keeper has written how the monitor ended and is gone. The monitor's copy
        // closes at its exec, so the lock is the keeper's alone.
        char lock[4096];
        memcpy(lock, exit_path, exit_n - 1);
        memcpy(lock + exit_n - 1, ".keep", 6);
        int lock_fd = open(lock, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
        // Someone may be looking at it this moment, or the last keeper be writing its last word.
        int held = lock_fd < 0 ? -1 : flock(lock_fd, LOCK_EX | LOCK_NB);
        for (int i = 0; lock_fd >= 0 && held < 0 && errno == EWOULDBLOCK && i < 500; i++) {
            usleep(10000);
            held = flock(lock_fd, LOCK_EX | LOCK_NB);
        }
        if (held < 0) {
            int32_t err = -errno;
            put_all(w, (const char *)&err, sizeof err);
            _exit(1);
        }
        // Its own pid, beside the exit file, written whole (a new file and a rename).
        char kp[4096], kt[4096];
        memcpy(kp, exit_path, exit_n - 1);
        memcpy(kp + exit_n - 1, ".keeper", 8);
        memcpy(kt, exit_path, exit_n - 1);
        memcpy(kt + exit_n - 1, ".keeper.tmp", 12);
        int kf = open(kt, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
        if (kf >= 0) {
            char kb[32];
            // Not snprintf: this is a fork of a process with threads, where only calls that take no
            // lock are safe.
            size_t kn = decimal(kb, (int64_t)getpid());
            kb[kn++] = '\n';
            if (write(kf, kb, kn) == (ssize_t)kn) {
                close(kf);
                rename(kt, kp);
            } else {
                close(kf);
                unlink(kt);
            }
        }
        int out_pipe[2];
        if (pipe2(out_pipe, O_CLOEXEC) < 0) {
            int32_t err = -errno;
            put_all(w, (const char *)&err, sizeof err);
            _exit(1);
        }
        pid_t m = fork();
        if (m == 0) {
            dup2(out_pipe[1], 1);
            dup2(out_pipe[1], 2);
            execve(argv[0], argv, envp);
            _exit(127);
        }
        if (m < 0) {
            int32_t err = -errno;
            put_all(w, (const char *)&err, sizeof err);
            _exit(1);
        }
        int32_t pid = (int32_t)m;
        put_all(w, (const char *)&pid, sizeof pid);
        close(w);
        close(out_pipe[1]);
        // Descriptor 1 is the console, and the only one the keeper has on it.
        close(2);
        keep_console(out_pipe[0], 1, console, older);
        int st = 0;
        while (waitpid(m, &st, 0) < 0 && errno == EINTR) {}
        char line[48];
        size_t len;
        if (WIFSIGNALED(st)) {
            memcpy(line, "signal ", 7);
            len = 7 + decimal(line + 7, WTERMSIG(st));
        } else {
            memcpy(line, "exit ", 5);
            len = 5 + decimal(line + 5, WEXITSTATUS(st));
        }
        line[len++] = '\n';
        int out = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
        if (out >= 0) {
            put_all(out, line, len);
            fsync(out);
            close(out);
            rename(tmp, exit_path);
        }
        _exit(0);
    }
    close(report[1]);
    free(argv);
    free(envp);
    int st;
    while (waitpid(a, &st, 0) < 0 && errno == EINTR) {}
    int32_t got = 0;
    ssize_t r;
    do { r = read(report[0], &got, sizeof got); } while (r < 0 && errno == EINTR);
    close(report[0]);
    if (r != (ssize_t)sizeof got) return -ECHILD;
    return got;
}

// Whether the keeper that writes `exit_path` is gone, its last word written: 1 when it is or
// never was, 0 while it lives, or -errno. A monitor that ended has a keeper for a moment more.
int32_t lx_keeper_gone(const uint8_t *exit_b, size_t exit_n) {
    const char *exit_path = cstr(exit_b, exit_n);
    char lock[4096];
    if (exit_path == NULL || exit_n + 8 > sizeof lock) return -EINVAL;
    memcpy(lock, exit_path, exit_n - 1);
    memcpy(lock + exit_n - 1, ".keep", 6);
    int fd = open(lock, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT ? 1 : neg();
    int r = flock(fd, LOCK_SH | LOCK_NB);
    int e = r == 0 ? 1 : (errno == EWOULDBLOCK ? 0 : neg());
    close(fd);
    return e;
}

// ---- Unix sockets with deadlines, on plain descriptors. ----

#include <poll.h>
#include <sys/socket.h>
#include <sys/un.h>

static int unix_addr(const char *p, struct sockaddr_un *addr) {
    size_t n = strlen(p);
    memset(addr, 0, sizeof *addr);
    addr->sun_family = AF_UNIX;
    if (n == 0 || n >= sizeof addr->sun_path) return -ENAMETOOLONG;
    memcpy(addr->sun_path, p, n);
    return 0;
}

// A listener at `path` with mode `mode` from the moment it exists. Anything at `path` that is a
// socket is replaced; anything else is refused.
int32_t lx_unix_listen(const uint8_t *path_b, size_t path_n, uint32_t mode) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL) return -EINVAL;
    struct sockaddr_un addr;
    int e = unix_addr(p, &addr);
    if (e < 0) return e;
    struct stat st;
    if (lstat(p, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) return -EEXIST;
        unlink(p);
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    // The name appears once the socket listens: a client that waits for the file and connects at
    // once would otherwise be refused between bind and listen. A socket keeps answering when its
    // file is renamed. A path too long for the extra bytes is bound where it is.
    struct sockaddr_un tmp = addr;
    size_t n = strlen(p);
    int moved = n + sizeof ".new" <= sizeof tmp.sun_path;
    if (moved) memcpy(tmp.sun_path + n, ".new", sizeof ".new");
    const char *at = moved ? tmp.sun_path : p;
    // One left by a process killed before the rename.
    if (moved && lstat(at, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) {
            close(fd);
            return -EEXIST;
        }
        unlink(at);
    }
    // bind gives the file the socket's own mode, less the umask. The umask is the whole process's:
    // changed here, a directory another thread makes at that moment could not be entered again.
    int b = fchmod(fd, mode);
    if (b == 0) b = bind(fd, (struct sockaddr *)&tmp, sizeof tmp);
    if (b < 0 || chmod(at, mode) < 0 || listen(fd, 16) < 0 || (moved && rename(at, p) < 0)) {
        e = neg();
        close(fd);
        return e;
    }
    return fd;
}

static int wait_for(int fd, short events, int32_t ms) {
    struct pollfd pf = {.fd = fd, .events = events};
    int r;
    do { r = poll(&pf, 1, ms); } while (r < 0 && errno == EINTR);
    if (r < 0) return neg();
    return r == 0 ? -EAGAIN : 0;
}

// A connection taken within `ms`, blocking. -EAGAIN when none came.
int32_t lx_unix_accept(int32_t fd, int32_t ms) {
    int w = wait_for(fd, POLLIN, ms);
    if (w < 0) return w;
    int c;
    do { c = accept4(fd, NULL, NULL, SOCK_CLOEXEC); } while (c < 0 && errno == EINTR);
    if (c < 0) return errno == EAGAIN ? -EAGAIN : neg();
    return c;
}

// A blocking connection to the listener at `path`.
int32_t lx_unix_connect(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL) return -EINVAL;
    struct sockaddr_un addr;
    int e = unix_addr(p, &addr);
    if (e < 0) return e;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
        e = neg();
        close(fd);
        return e;
    }
    return fd;
}

// What arrives within `ms`, at most `len` bytes: the count, 0 at the end of the stream, or
// -EAGAIN when nothing came.
int64_t lx_recv(int32_t fd, uint8_t *buf, size_t len, int32_t ms) {
    int w = wait_for(fd, POLLIN, ms);
    if (w < 0) return w;
    ssize_t r;
    do { r = recv(fd, buf, len, MSG_DONTWAIT); } while (r < 0 && errno == EINTR);
    if (r < 0) return errno == EAGAIN ? -EAGAIN : neg();
    return r;
}

// Sends all of `buf`, within `ms` for each wait.
int32_t lx_send_all(int32_t fd, const uint8_t *buf, size_t len, int32_t ms) {
    size_t at = 0;
    while (at < len) {
        int w = wait_for(fd, POLLOUT, ms);
        if (w < 0) return w;
        ssize_t r = send(fd, buf + at, len - at, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (r < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (r < 0) return neg();
        at += (size_t)r;
    }
    return 0;
}

int32_t lx_close(int32_t fd) { return close(fd) < 0 ? neg() : 0; }

// ---- Disk locks. ----

// Whether a process holds a lock on the file at `path` that would keep a writer out, as Cloud
// Hypervisor takes on a disk it runs (an open file description lock). 0 when free, 1 when held,
// or -errno. A monitor killed a moment ago can hold it a little longer, while the kernel lets go
// of its io_uring.
int32_t lx_disk_locked(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL) return -EINVAL;
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return neg();
    struct flock fl;
    memset(&fl, 0, sizeof fl);
    fl.l_type = F_WRLCK;
    fl.l_whence = SEEK_SET;
    int r = fcntl(fd, F_OFD_GETLK, &fl);
    int e = r < 0 ? neg() : (fl.l_type == F_UNLCK ? 0 : 1);
    close(fd);
    return e;
}
