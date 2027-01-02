// The Linux calls mend-guest makes, behind `guest.Sys`. Each returns a value or -errno, never
// sets state Blood has to read back, and allocates nothing after fork.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/utsname.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#ifndef CLOSE_RANGE_CLOEXEC
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#endif

// Where a spawn failed: the order of guestproto.Stage.
// How long a start waits for its child to reach exec. Long enough for a cold or busy disk to load
// a large program, since a start that fails refuses its turn for good; and under the 10 s a
// caller of the guest gives a call (`guesthost.CALL_MS`), so a held child can never stop the
// loop for good and every other caller still gets its answer. It must stay under CALL_MS.
#define SPAWN_REPORT_MS 8000

enum { STAGE_PIPES, STAGE_TERMINAL, STAGE_FORK, STAGE_SESSION, STAGE_GROUPS, STAGE_IDENTITY,
       STAGE_DIRECTORY, STAGE_EXEC };

static int neg(void) { return errno > 0 ? -errno : -EIO; }

// A NUL-terminated string Blood passed as bytes: the last byte must be the NUL.
static const char *cstr(const uint8_t *p, size_t n) {
    if (p == NULL || n == 0 || p[n - 1] != 0) return NULL;
    return (const char *)p;
}

// The strings of a blob of NUL-terminated strings, in a NULL-terminated array.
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

// In the child: report the stage and errno, then exit.
static void die(int fd, int stage) {
    int32_t report[2] = {stage, errno};
    ssize_t r;
    do { r = write(fd, report, sizeof report); } while (r < 0 && errno == EINTR);
    _exit(127);
}

// In the child: exec `file`, searching the PATH of `envp`, as execvpe does with its own.
static void exec_search(const char *file, char **argv, char **envp) {
    if (strchr(file, '/') != NULL) {
        execve(file, argv, envp);
        return;
    }
    const char *path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    for (char **e = envp; *e != NULL; e++) {
        if (strncmp(*e, "PATH=", 5) == 0) { path = *e + 5; break; }
    }
    size_t flen = strlen(file);
    int seen_eacces = 0;
    char buf[4096];
    for (const char *p = path;; ) {
        const char *end = strchr(p, ':');
        size_t dlen = end ? (size_t)(end - p) : strlen(p);
        if (dlen + flen + 2 <= sizeof buf) {
            size_t n = 0;
            if (dlen == 0) { buf[n++] = '.'; } else { memcpy(buf, p, dlen); n = dlen; }
            buf[n++] = '/';
            memcpy(buf + n, file, flen + 1);
            execve(buf, argv, envp);
            if (errno == EACCES) seen_eacces = 1;
            else if (errno != ENOENT && errno != ENOTDIR) return;
        }
        if (end == NULL) break;
        p = end + 1;
    }
    errno = seen_eacces ? EACCES : ENOENT;
}

// Starts a process in its own session, so it leads its own process group.
//   argv, env: NUL-terminated strings, one after another. cwd: one, or a lone NUL for none.
//   ids: [has_user, uid, gid, ngroups, group...]. tty: [use_pty, rows, cols].
//   out: [pid, stdin, stdout, stderr, stage, errno]: the parent's ends, non-blocking. With a
//   PTY, stdin and stdout are the same master and stderr is -1.
// Returns 0, or -1 with the stage and errno in out[4] and out[5].
int32_t mg_spawn(const uint8_t *argv_blob, size_t argv_len, const uint8_t *env_blob, size_t env_len,
                 const uint8_t *cwd_blob, size_t cwd_len, const uint32_t *ids, size_t ids_len,
                 const uint16_t *tty, size_t tty_len, int32_t *out, size_t out_len) {
    if (out_len < 6 || ids_len < 4 || tty_len < 3 || ids_len < 4 + (size_t)ids[3]) return -EINVAL;
    out[0] = out[1] = out[2] = out[3] = -1;
    out[4] = STAGE_PIPES;
    out[5] = 0;
    const char *cwd = cstr(cwd_blob, cwd_len);
    char **argv = split(argv_blob, argv_len);
    char **envp = split(env_blob, env_len);
    if (cwd == NULL || argv == NULL || envp == NULL || argv[0] == NULL) {
        free(argv);
        free(envp);
        out[5] = EINVAL;
        return -1;
    }
    int use_pty = tty[0] != 0;
    int in_p[2] = {-1, -1}, out_p[2] = {-1, -1}, err_p[2] = {-1, -1}, report[2] = {-1, -1};
    int master = -1, slave = -1;
    int stage = STAGE_PIPES;
    if (pipe2(report, O_CLOEXEC) < 0) goto fail;
    if (use_pty) {
        stage = STAGE_TERMINAL;
        master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
        if (master < 0) goto fail;
        if (grantpt(master) < 0 || unlockpt(master) < 0) goto fail;
        char name[128];
        if (ptsname_r(master, name, sizeof name) != 0) goto fail;
        struct winsize ws = {.ws_row = tty[1], .ws_col = tty[2]};
        if (ioctl(master, TIOCSWINSZ, &ws) < 0) goto fail;
        slave = open(name, O_RDWR | O_NOCTTY | O_CLOEXEC);
        if (slave < 0) goto fail;
    } else {
        if (pipe2(in_p, O_CLOEXEC) < 0 || pipe2(out_p, O_CLOEXEC) < 0 || pipe2(err_p, O_CLOEXEC) < 0) goto fail;
    }
    stage = STAGE_FORK;
    pid_t pid = fork();
    if (pid < 0) goto fail;
    if (pid == 0) {
        int w = report[1];
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        for (int s = 1; s < NSIG; s++) {
            if (s != SIGKILL && s != SIGSTOP) signal(s, SIG_DFL);
        }
        if (setsid() < 0) die(w, STAGE_SESSION);
        if (use_pty) {
            if (ioctl(slave, TIOCSCTTY, 0) < 0) die(w, STAGE_TERMINAL);
            if (dup2(slave, 0) < 0 || dup2(slave, 1) < 0 || dup2(slave, 2) < 0) die(w, STAGE_TERMINAL);
        } else {
            if (dup2(in_p[0], 0) < 0 || dup2(out_p[1], 1) < 0 || dup2(err_p[1], 2) < 0) die(w, STAGE_PIPES);
        }
        // A guest that is not root can still run a process as itself, with no change to make.
        int same = ids[1] == geteuid() && ids[2] == getegid() && geteuid() != 0;
        if (ids[0] != 0 && !same) {
            gid_t groups[64];
            size_t n = ids[3] < 64 ? ids[3] : 64;
            for (size_t i = 0; i < n; i++) groups[i] = ids[4 + i];
            if (setgroups(n, groups) < 0) die(w, STAGE_GROUPS);
            if (setgid(ids[2]) < 0) die(w, STAGE_IDENTITY);
            if (setuid(ids[1]) < 0) die(w, STAGE_IDENTITY);
        }
        if (cwd[0] != 0 && chdir(cwd) < 0) die(w, STAGE_DIRECTORY);
        // Nothing of the daemon's beyond the three streams reaches the program.
        if (syscall(SYS_close_range, 3U, ~0U, CLOSE_RANGE_CLOEXEC) < 0) {
            for (int fd = 3; fd < 4096; fd++) if (fd != w) fcntl(fd, F_SETFD, FD_CLOEXEC);
        }
        exec_search(argv[0], argv, envp);
        die(w, STAGE_EXEC);
    }
    free(argv);
    free(envp);
    argv = envp = NULL;
    close(report[1]);
    report[1] = -1;
    if (use_pty) {
        close(slave);
        slave = -1;
    } else {
        close(in_p[0]);
        close(out_p[1]);
        close(err_p[1]);
        in_p[0] = out_p[1] = err_p[1] = -1;
    }
    // The report pipe closes at exec, or carries the stage that failed. The guest's one loop waits
    // here, so the wait is bounded: a child held between fork and exec (a filesystem that does
    // not answer, a SIGSTOP from the workspace's own user once it is that user) would otherwise
    // stop every session's output, its saves and the node's requests until it moved. Past the
    // deadline the child is killed and the start fails as not reaching exec (ETIMEDOUT); a child
    // that cannot die yet is reaped later by the loop's reaper, which takes any child.
    int32_t got[2];
    ssize_t r = -1;
    int timed_out = 0;
    for (;;) {
        struct pollfd pf = {.fd = report[0], .events = POLLIN};
        int n = poll(&pf, 1, SPAWN_REPORT_MS);
        if (n < 0 && errno == EINTR) continue;
        if (n == 0) { timed_out = 1; break; }
        do { r = read(report[0], got, sizeof got); } while (r < 0 && errno == EINTR);
        break;
    }
    close(report[0]);
    if (timed_out) {
        kill(pid, SIGKILL);
        int st;
        while (waitpid(pid, &st, WNOHANG) < 0 && errno == EINTR) {}
        if (use_pty) close(master);
        else { close(in_p[1]); close(out_p[0]); close(err_p[0]); }
        out[4] = STAGE_EXEC;
        out[5] = ETIMEDOUT;
        return -1;
    }
    if (r == (ssize_t)sizeof got) {
        int st;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
        if (use_pty) close(master);
        else { close(in_p[1]); close(out_p[0]); close(err_p[0]); }
        out[4] = got[0];
        out[5] = got[1];
        return -1;
    }
    out[0] = pid;
    if (use_pty) {
        fcntl(master, F_SETFL, fcntl(master, F_GETFL) | O_NONBLOCK);
        out[1] = master;
        out[2] = master;
        out[3] = -1;
    } else {
        int fds[3] = {in_p[1], out_p[0], err_p[0]};
        for (int i = 0; i < 3; i++) fcntl(fds[i], F_SETFL, fcntl(fds[i], F_GETFL) | O_NONBLOCK);
        out[1] = in_p[1];
        out[2] = out_p[0];
        out[3] = err_p[0];
    }
    return 0;
fail:
    out[4] = stage;
    out[5] = errno;
    free(argv);
    free(envp);
    int fds[] = {in_p[0], in_p[1], out_p[0], out_p[1], err_p[0], err_p[1], report[0], report[1], master, slave};
    for (size_t i = 0; i < sizeof fds / sizeof fds[0]; i++) if (fds[i] >= 0) close(fds[i]);
    return -1;
}

// Once, at start: become the subreaper for everything below, make sure 0 to 2 are open so no
// pipe lands there, ignore SIGPIPE, and take SIGCHLD, SIGTERM, SIGINT and SIGHUP through a
// signalfd. Returns the signalfd.
int32_t mg_init(void) {
    prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    for (int fd = 0; fd < 3; fd++) {
        if (fcntl(fd, F_GETFD) < 0) {
            int n = open("/dev/null", O_RDWR);
            if (n >= 0 && n != fd) { dup2(n, fd); close(n); }
        }
    }
    signal(SIGPIPE, SIG_IGN);
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGCHLD);
    sigaddset(&set, SIGTERM);
    sigaddset(&set, SIGINT);
    sigaddset(&set, SIGHUP);
    if (sigprocmask(SIG_BLOCK, &set, NULL) < 0) return neg();
    int fd = signalfd(-1, &set, SFD_NONBLOCK | SFD_CLOEXEC);
    return fd < 0 ? neg() : fd;
}

// Drains the signalfd: bit 0 SIGCHLD, 1 SIGTERM, 2 SIGINT, 3 SIGHUP.
int32_t mg_signals(int32_t fd) {
    int32_t bits = 0;
    struct signalfd_siginfo info;
    while (read(fd, &info, sizeof info) == (ssize_t)sizeof info) {
        switch (info.ssi_signo) {
        case SIGCHLD: bits |= 1; break;
        case SIGTERM: bits |= 2; break;
        case SIGINT: bits |= 4; break;
        case SIGHUP: bits |= 8; break;
        }
    }
    return bits;
}

// Reaps one exited child, whichever it is. out: [signalled, code or signal, core].
// Returns its pid, 0 when none has exited, -ECHILD when there are no children.
int32_t mg_reap(int32_t *out, size_t out_len) {
    if (out_len < 3) return -EINVAL;
    int st;
    pid_t pid;
    do { pid = waitpid(-1, &st, WNOHANG); } while (pid < 0 && errno == EINTR);
    if (pid <= 0) return pid == 0 ? 0 : neg();
    if (WIFSIGNALED(st)) {
        out[0] = 1;
        out[1] = WTERMSIG(st);
        out[2] = WCOREDUMP(st) ? 1 : 0;
    } else {
        out[0] = 0;
        out[1] = WEXITSTATUS(st);
        out[2] = 0;
    }
    return pid;
}

int32_t mg_kill_group(int32_t pgid, int32_t sig) {
    if (pgid <= 1) return -EINVAL;
    return kill(-pgid, sig) < 0 ? neg() : 0;
}

// The process group in the foreground of the terminal whose master is `fd`, as a terminal that
// closes would signal it.
int32_t mg_foreground(int32_t fd) {
    pid_t g = tcgetpgrp(fd);
    return g < 0 ? neg() : (int32_t)g;
}

// Signals every process of session `sid` whatever its group: a shell's jobs, a program started
// with nohup. Returns how many it signalled.
int32_t mg_kill_session(int32_t sid, int32_t sig) {
    if (sid <= 1) return -EINVAL;
    DIR *d = opendir("/proc");
    if (!d) return neg();
    int32_t n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        char *end;
        long pid = strtol(e->d_name, &end, 10);
        if (*end != 0 || pid <= 1) continue;
        char path[64], buf[512];
        snprintf(path, sizeof path, "/proc/%ld/stat", pid);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        ssize_t got = read(fd, buf, sizeof buf - 1);
        close(fd);
        if (got <= 0) continue;
        buf[got] = 0;
        // The name may hold any bytes, ")" among them: the fields follow the last one.
        char *r = strrchr(buf, ')');
        if (!r) continue;
        char state;
        int ppid, pgrp, session;
        if (sscanf(r + 1, " %c %d %d %d", &state, &ppid, &pgrp, &session) != 4) continue;
        if (session == sid && kill((pid_t)pid, sig) == 0) n++;
    }
    closedir(d);
    return n;
}

struct mg_proc_entry {
    int32_t pid;
    int32_t ppid;
    int32_t sid;
    uint8_t marked;
};

static int mg_scan_procs(struct mg_proc_entry *list, int max_n) {
    DIR *d = opendir("/proc");
    if (!d) return neg();
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL && n < max_n) {
        char *end;
        long pid = strtol(e->d_name, &end, 10);
        if (*end != 0 || pid <= 1) continue;
        char path[64], buf[512];
        snprintf(path, sizeof path, "/proc/%ld/stat", pid);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        ssize_t got = read(fd, buf, sizeof buf - 1);
        close(fd);
        if (got <= 0) continue;
        buf[got] = 0;
        char *r = strrchr(buf, ')');
        if (!r) continue;
        char state;
        int ppid, pgrp, session;
        if (sscanf(r + 1, " %c %d %d %d", &state, &ppid, &pgrp, &session) != 4) continue;
        list[n].pid = (int32_t)pid;
        list[n].ppid = (int32_t)ppid;
        list[n].sid = (int32_t)session;
        list[n].marked = 0;
        n++;
    }
    closedir(d);
    return n;
}

static int mg_has_sid(const int32_t *sids, int n, int32_t sid) {
    for (int i = 0; i < n; i++) if (sids[i] == sid) return 1;
    return 0;
}

static int mg_mark_tree(struct mg_proc_entry *list, int n, int32_t root_pid, int32_t *sids, int max_sids) {
    int nsids = 0;
    if (root_pid > 1 && nsids < max_sids) sids[nsids++] = root_pid;
    for (int i = 0; i < n; i++) {
        if (list[i].pid == root_pid || list[i].sid == root_pid) {
            list[i].marked = 1;
            if (list[i].sid > 1 && !mg_has_sid(sids, nsids, list[i].sid) && nsids < max_sids) {
                sids[nsids++] = list[i].sid;
            }
        }
    }
    int changed = 1;
    while (changed) {
        changed = 0;
        for (int i = 0; i < n; i++) {
            if (list[i].marked) continue;
            int hit = (list[i].sid > 1 && mg_has_sid(sids, nsids, list[i].sid));
            if (!hit) {
                for (int j = 0; j < n; j++) {
                    if (list[j].marked && list[j].pid == list[i].ppid) { hit = 1; break; }
                }
            }
            if (hit) {
                list[i].marked = 1;
                changed = 1;
                if (list[i].sid > 1 && !mg_has_sid(sids, nsids, list[i].sid) && nsids < max_sids) {
                    sids[nsids++] = list[i].sid;
                }
            }
        }
    }
    return nsids;
}

// Collects all session IDs belonging to `root_pid` and any of its descendants (including PTY/setsid
// children in new sessions). Returns count written to `out` or -errno.
int32_t mg_tree_sids(int32_t root_pid, int32_t *out, size_t max_out) {
    if (root_pid <= 1 || out == NULL || max_out == 0) return -EINVAL;
    struct mg_proc_entry *list = (struct mg_proc_entry *)malloc(sizeof(struct mg_proc_entry) * 4096);
    if (!list) return -ENOMEM;
    int n = mg_scan_procs(list, 4096);
    if (n < 0) { free(list); return n; }
    int32_t sids[256];
    int cap = max_out < 256 ? (int)max_out : 256;
    int nsids = mg_mark_tree(list, n, root_pid, sids, cap);
    for (int i = 0; i < nsids; i++) out[i] = sids[i];
    free(list);
    return nsids;
}

// Signals `root_pid`, every descendant in `/proc`, and every process sharing any descendant's
// session (catching `sshd -i` PTY children that called `setsid()`). Returns count signalled.
int32_t mg_kill_tree(int32_t root_pid, int32_t sig) {
    if (root_pid <= 1) return -EINVAL;
    struct mg_proc_entry *list = (struct mg_proc_entry *)malloc(sizeof(struct mg_proc_entry) * 4096);
    if (!list) return -ENOMEM;
    int n = mg_scan_procs(list, 4096);
    if (n < 0) { free(list); return n; }
    int32_t sids[256];
    (void)mg_mark_tree(list, n, root_pid, sids, 256);
    int32_t sent = 0;
    for (int i = 0; i < n; i++) {
        if (list[i].marked && kill((pid_t)list[i].pid, sig) == 0) sent++;
    }
    free(list);
    return sent;
}

int32_t mg_resize(int32_t fd, uint16_t rows, uint16_t cols) {
    struct winsize ws = {.ws_row = rows, .ws_col = cols};
    return ioctl(fd, TIOCSWINSZ, &ws) < 0 ? neg() : 0;
}

int64_t mg_read(int32_t fd, uint8_t *buf, size_t len) {
    ssize_t r;
    do { r = read(fd, buf, len); } while (r < 0 && errno == EINTR);
    return r < 0 ? neg() : r;
}

int64_t mg_write(int32_t fd, const uint8_t *buf, size_t len) {
    if (len == 0) return 0;
    ssize_t r;
    do { r = write(fd, buf, len); } while (r < 0 && errno == EINTR);
    return r < 0 ? neg() : r;
}

int64_t mg_pread(int32_t fd, uint8_t *buf, size_t len, int64_t off) {
    size_t got = 0;
    while (got < len) {
        ssize_t r = pread(fd, buf + got, len - got, off + (int64_t)got);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return neg();
        if (r == 0) break;
        got += (size_t)r;
    }
    return (int64_t)got;
}

int64_t mg_pwrite(int32_t fd, const uint8_t *buf, size_t len, int64_t off) {
    size_t put = 0;
    while (put < len) {
        ssize_t r = pwrite(fd, buf + put, len - put, off + (int64_t)put);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return neg();
        put += (size_t)r;
    }
    return (int64_t)put;
}

int32_t mg_close(int32_t fd) { return close(fd) < 0 ? neg() : 0; }

int32_t mg_open_file(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    int fd = open(p, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    return fd < 0 ? neg() : fd;
}

int32_t mg_unlink(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    return unlink(p) < 0 ? neg() : 0;
}

int32_t mg_make_dir(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    if (mkdir(p, 0700) < 0 && errno != EEXIST) return neg();
    struct stat st;
    if (stat(p, &st) < 0) return neg();
    return S_ISDIR(st.st_mode) ? 0 : -ENOTDIR;
}

// The socket's mode: 0600 from the moment it exists, owned by whoever runs the daemon.
int32_t mg_listen(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (p == NULL || len > sizeof addr.sun_path) return -EINVAL;
    memcpy(addr.sun_path, p, len);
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
    // bind gives the file the socket's own mode, less the umask, which stays as it is.
    int b = fchmod(fd, 0600);
    if (b == 0) b = bind(fd, (struct sockaddr *)&tmp, sizeof tmp);
    if (b < 0 || chmod(at, 0600) < 0 || listen(fd, 128) < 0 || (moved && rename(at, p) < 0)) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

int32_t mg_accept(int32_t fd) {
    int c;
    do { c = accept4(fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC); } while (c < 0 && errno == EINTR);
    return c < 0 ? neg() : c;
}

// The uid of the process on the other end of a Unix socket.
int64_t mg_peer_uid(int32_t fd) {
    struct ucred cred;
    socklen_t n = sizeof cred;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) < 0) return neg();
    return (int64_t)cred.uid;
}

int32_t mg_connect(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (p == NULL || len > sizeof addr.sun_path) return -EINVAL;
    memcpy(addr.sun_path, p, len);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

int32_t mg_epoll(void) {
    int fd = epoll_create1(EPOLL_CLOEXEC);
    return fd < 0 ? neg() : fd;
}

// op: 1 add, 2 delete, 3 modify. events: 1 readable, 4 writable (EPOLLIN, EPOLLOUT).
int32_t mg_watch(int32_t ep, int32_t op, int32_t fd, uint32_t events, uint64_t token) {
    struct epoll_event ev = {.events = events, .data.u64 = token};
    return epoll_ctl(ep, op, fd, &ev) < 0 ? neg() : 0;
}

// Waits up to `ms` (-1: no limit). out gets [token, flags] pairs. Returns how many.
int32_t mg_wait(int32_t ep, uint64_t *out, size_t out_len, int32_t ms) {
    struct epoll_event evs[64];
    int max = (int)(out_len / 2 < 64 ? out_len / 2 : 64);
    int n = epoll_wait(ep, evs, max, ms);
    if (n < 0) return errno == EINTR ? 0 : neg();
    for (int i = 0; i < n; i++) {
        out[2 * i] = evs[i].data.u64;
        out[2 * i + 1] = evs[i].events;
    }
    return n;
}

int64_t mg_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int32_t mg_getpid(void) { return (int32_t)getpid(); }
int32_t mg_euid(void) { return (int32_t)geteuid(); }

// The resident set of process `pid` in KiB, from /proc, or -errno.
int64_t mg_rss_kib(int32_t pid) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/statm", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return neg();
    char buf[128];
    ssize_t r = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (r <= 0) return -EIO;
    buf[r] = 0;
    long size = 0, resident = 0;
    if (sscanf(buf, "%ld %ld", &size, &resident) != 2) return -EIO;
    return resident * (sysconf(_SC_PAGESIZE) / 1024);
}

int32_t mg_sleep_ms(int32_t ms) {
    struct timespec ts = {.tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000};
    while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {}
    return 0;
}

int32_t mg_chmod(const uint8_t *path, size_t len, uint32_t mode) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    return chmod(p, mode) < 0 ? neg() : 0;
}

// The permission bits of `path`, or -errno.
int32_t mg_mode(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    struct stat st;
    return lstat(p, &st) < 0 ? neg() : (int32_t)(st.st_mode & 07777);
}

// Whether `fd` becomes readable within `ms`: 1 yes, 0 no, or -errno.
int32_t mg_readable(int32_t fd, int32_t ms) {
    struct pollfd p = {.fd = fd, .events = POLLIN};
    int r;
    do { r = poll(&p, 1, ms); } while (r < 0 && errno == EINTR);
    return r < 0 ? neg() : r;
}

// The path of this program, NUL-terminated in `buf`. Returns its length or -errno.
int32_t mg_self_exe(uint8_t *buf, size_t len) {
    if (len < 2) return -EINVAL;
    ssize_t n = readlink("/proc/self/exe", (char *)buf, len - 1);
    if (n < 0) return neg();
    buf[n] = 0;
    return (int32_t)n;
}

// In a child that has become the user in `ids` (as mg_spawn does), makes the missing parents of
// `path` with mode 0700 and writes `data` there. Without `append` it writes a new file beside
// `path` and renames it over, so a link at `path` is replaced, never followed. With `append` the
// file must already be a regular file, and a link there is refused. Returns 0 or -errno.
static int write_as_user(const char *path, const uint8_t *data, size_t len, uint32_t mode, int append) {
    char dir[4096];
    size_t plen = strlen(path);
    if (plen >= sizeof dir) return ENAMETOOLONG;
    memcpy(dir, path, plen + 1);
    for (size_t i = 1; i < plen; i++) {
        if (dir[i] != '/') continue;
        dir[i] = 0;
        if (mkdir(dir, 0700) < 0 && errno != EEXIST) return errno;
        dir[i] = '/';
    }
    int fd;
    char tmp[4096 + 32];
    if (append) {
        // Non-blocking, so a pipe planted here fails at once instead of waiting for a reader.
        fd = open(path, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0) return errno;
        struct stat st;
        if (fstat(fd, &st) < 0) return errno;
        if (!S_ISREG(st.st_mode)) return EINVAL;
    } else {
        snprintf(tmp, sizeof tmp, "%s.mend-%d", path, (int)getpid());
        fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
        if (fd < 0) return errno;
        if (fchmod(fd, mode) < 0) { int e = errno; unlink(tmp); return e; }
    }
    size_t put = 0;
    while (put < len) {
        ssize_t r = write(fd, data + put, len - put);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) { int e = errno; if (!append) unlink(tmp); return e; }
        put += (size_t)r;
    }
    if (fsync(fd) < 0 || close(fd) < 0) { int e = errno; if (!append) unlink(tmp); return e; }
    if (!append && rename(tmp, path) < 0) { int e = errno; unlink(tmp); return e; }
    return 0;
}

// Writes a file as another user: path NUL-terminated, ids as in mg_spawn. The child's exit
// status carries the errno. Returns 0 or -errno.
int32_t mg_write_file(const uint8_t *path_blob, size_t path_len, const uint8_t *data, size_t data_len,
                      const uint32_t *ids, size_t ids_len, uint32_t mode, int32_t append) {
    const char *path = cstr(path_blob, path_len);
    if (path == NULL || path[0] != '/' || ids_len < 4 || ids_len < 4 + (size_t)ids[3]) return -EINVAL;
    pid_t pid = fork();
    if (pid < 0) return neg();
    if (pid == 0) {
        umask(077);
        int same = ids[1] == geteuid() && ids[2] == getegid();
        if (ids[0] != 0 && !same) {
            gid_t groups[64];
            size_t n = ids[3] < 64 ? ids[3] : 64;
            for (size_t i = 0; i < n; i++) groups[i] = ids[4 + i];
            if (setgroups(n, groups) < 0 || setgid(ids[2]) < 0 || setuid(ids[1]) < 0) _exit(EPERM);
        }
        int e = write_as_user(path, data, data_len, mode & 0777, append != 0);
        _exit(e > 0 && e < 256 ? e : (e == 0 ? 0 : EIO));
    }
    int st;
    pid_t w;
    do { w = waitpid(pid, &st, 0); } while (w < 0 && errno == EINTR);
    if (w < 0) return neg();
    if (!WIFEXITED(st)) return -EIO;
    return -WEXITSTATUS(st);
}

// Waits up to `ms` for either descriptor to be readable or closed. Returns bit 0 for `a`, bit 1
// for `b`, 0 on timeout, or -errno.
int32_t mg_poll2(int32_t a, int32_t b, int32_t ms) {
    struct pollfd p[2] = {{.fd = a, .events = POLLIN}, {.fd = b, .events = POLLIN}};
    int r;
    do { r = poll(p, 2, ms); } while (r < 0 && errno == EINTR);
    if (r < 0) return neg();
    int bits = 0;
    if (p[0].revents != 0) bits |= 1;
    if (p[1].revents != 0) bits |= 2;
    return bits;
}

// ---- A guest in a microVM: mounts, the root, vsock, the clock, power. ----

#include <net/if.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/syscall.h>

// vsock, written out here: musl's headers have no <linux/vm_sockets.h>, and the layout is ABI.
#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif
struct mg_sockaddr_vm {
    sa_family_t svm_family;
    unsigned short svm_reserved1;
    unsigned int svm_port;
    unsigned int svm_cid;
    unsigned char svm_flags;
    unsigned char svm_zero[3];
};
#define MG_VMADDR_CID_ANY 0xffffffffU
#define MG_SO_VM_SOCKETS_CONNECT_TIMEOUT_OLD 6

// mount(2). `data` may be a lone NUL for none. Returns 0 or -errno.
int32_t mg_mount(const uint8_t *src_b, size_t src_n, const uint8_t *target_b, size_t target_n,
                 const uint8_t *type_b, size_t type_n, uint64_t flags, const uint8_t *data_b, size_t data_n) {
    const char *src = cstr(src_b, src_n), *target = cstr(target_b, target_n);
    const char *type = cstr(type_b, type_n), *data = cstr(data_b, data_n);
    if (src == NULL || target == NULL || type == NULL || data == NULL) return -EINVAL;
    int r = mount(src[0] ? src : NULL, target, type[0] ? type : NULL, (unsigned long)flags,
                  data[0] ? data : NULL);
    return r < 0 ? neg() : 0;
}

int32_t mg_make_dir_mode(const uint8_t *path, size_t len, uint32_t mode) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    if (mkdir(p, mode) < 0 && errno != EEXIST) return neg();
    struct stat st;
    if (lstat(p, &st) < 0) return neg();
    return S_ISDIR(st.st_mode) ? 0 : -ENOTDIR;
}

int32_t mg_symlink(const uint8_t *target_b, size_t target_n, const uint8_t *link_b, size_t link_n) {
    const char *target = cstr(target_b, target_n), *link = cstr(link_b, link_n);
    if (target == NULL || link == NULL) return -EINVAL;
    if (symlink(target, link) < 0 && errno != EEXIST) return neg();
    return 0;
}

// Makes `path` the root: from inside it, pivot_root(".", ".") stacks the old root on top, and a
// lazy unmount takes it away. Returns 0 or -errno.
int32_t mg_enter_root(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    if (chdir(p) < 0) return neg();
    if (syscall(SYS_pivot_root, ".", ".") < 0) return neg();
    if (umount2(".", MNT_DETACH) < 0) return neg();
    if (chdir("/") < 0) return neg();
    return 0;
}

int32_t mg_hostname(const uint8_t *name, size_t len) {
    const char *n = cstr(name, len);
    if (n == NULL) return -EINVAL;
    return sethostname(n, strlen(n)) < 0 ? neg() : 0;
}

int32_t mg_set_clock(int64_t ns) {
    struct timespec ts = {.tv_sec = ns / 1000000000, .tv_nsec = ns % 1000000000};
    return clock_settime(CLOCK_REALTIME, &ts) < 0 ? neg() : 0;
}

// Brings `lo` up. Its addresses come with it.
int32_t mg_loopback_up(void) {
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    strncpy(ifr.ifr_name, "lo", IFNAMSIZ - 1);
    int r = ioctl(fd, SIOCGIFFLAGS, &ifr);
    if (r == 0) {
        ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
        r = ioctl(fd, SIOCSIFFLAGS, &ifr);
    }
    int e = r < 0 ? neg() : 0;
    close(fd);
    return e;
}

#include <arpa/inet.h>
#include <net/route.h>
#include <netinet/in.h>

static int if_addr(int s, const char *name, unsigned long req, uint32_t addr_be) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
    sin->sin_family = AF_INET;
    sin->sin_addr.s_addr = addr_be;
    return ioctl(s, req, &ifr) < 0 ? neg() : 0;
}

// Brings up the interface `name` with `addr`/`prefix` and `mtu`, and a default route through
// `gateway`. Addresses are in network order. A route that is there already is not an error.
int32_t mg_net_up(const uint8_t *name_b, size_t name_n, uint32_t addr, uint32_t prefix, uint32_t gateway, uint32_t mtu) {
    const char *name = cstr(name_b, name_n);
    if (name == NULL || prefix > 32) return -EINVAL;
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return neg();
    uint32_t mask = prefix == 0 ? 0 : htonl(~((1U << (32 - prefix)) - 1));
    if (prefix == 32) mask = 0xffffffffU;
    int e = if_addr(s, name, SIOCSIFADDR, addr);
    if (e == 0) e = if_addr(s, name, SIOCSIFNETMASK, mask);
    struct ifreq ifr;
    if (e == 0) {
        memset(&ifr, 0, sizeof ifr);
        strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
        ifr.ifr_mtu = (int)mtu;
        if (ioctl(s, SIOCSIFMTU, &ifr) < 0) e = neg();
    }
    if (e == 0) {
        memset(&ifr, 0, sizeof ifr);
        strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
        if (ioctl(s, SIOCGIFFLAGS, &ifr) < 0) e = neg();
        ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
        if (e == 0 && ioctl(s, SIOCSIFFLAGS, &ifr) < 0) e = neg();
    }
    if (e == 0) {
        struct rtentry rt;
        memset(&rt, 0, sizeof rt);
        struct sockaddr_in *dst = (struct sockaddr_in *)&rt.rt_dst;
        struct sockaddr_in *gw = (struct sockaddr_in *)&rt.rt_gateway;
        struct sockaddr_in *mk = (struct sockaddr_in *)&rt.rt_genmask;
        dst->sin_family = gw->sin_family = mk->sin_family = AF_INET;
        gw->sin_addr.s_addr = gateway;
        rt.rt_flags = RTF_UP | RTF_GATEWAY;
        rt.rt_dev = (char *)name;
        if (ioctl(s, SIOCADDRT, &rt) < 0 && errno != EEXIST) e = neg();
    }
    close(s);
    return e;
}

// Writes `text` to an existing file such as one under /proc/sys.
int32_t mg_write_existing(const uint8_t *path, size_t len, const uint8_t *text, size_t text_n) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    int fd = open(p, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return neg();
    ssize_t r = write(fd, text, text_n);
    int e = r == (ssize_t)text_n ? 0 : (r < 0 ? neg() : -EIO);
    close(fd);
    return e;
}

// sync(), then syncfs of the filesystem holding `path`. Returns 0 only when that syncfs did.
int32_t mg_sync_fs(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    sync();
    int fd = open(p, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return neg();
    int r = syncfs(fd);
    int e = r < 0 ? neg() : 0;
    close(fd);
    return e;
}

// Signals every process but this one, as PID 1 can.
int32_t mg_kill_all(int32_t sig) {
    if (kill(-1, sig) < 0 && errno != ESRCH) return neg();
    return 0;
}

// Powers the machine off. Returns only when the kernel refused.
int32_t mg_power_off(void) {
    sync();
    reboot(RB_POWER_OFF);
    return neg();
}

// A non-blocking vsock listener on `port`, any CID.
int32_t mg_vsock_listen(uint32_t port) {
    int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    struct mg_sockaddr_vm addr = {.svm_family = AF_VSOCK, .svm_port = port, .svm_cid = MG_VMADDR_CID_ANY};
    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0 || listen(fd, 64) < 0) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

// The CID of the peer of a vsock connection.
int64_t mg_vsock_peer(int32_t fd) {
    struct mg_sockaddr_vm addr;
    socklen_t n = sizeof addr;
    if (getpeername(fd, (struct sockaddr *)&addr, &n) < 0) return neg();
    if (addr.svm_family != AF_VSOCK) return -EAFNOSUPPORT;
    return (int64_t)addr.svm_cid;
}

// A blocking connection to vsock `cid:port`, given up after `ms`.
int32_t mg_vsock_connect(uint32_t cid, uint32_t port, int32_t ms) {
    int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    struct timeval tv = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
    setsockopt(fd, AF_VSOCK, MG_SO_VM_SOCKETS_CONNECT_TIMEOUT_OLD, &tv, sizeof tv);
    struct mg_sockaddr_vm addr = {.svm_family = AF_VSOCK, .svm_port = port, .svm_cid = cid};
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

// Opens an input device to watch for the power button.
int32_t mg_open_input(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    int fd = open(p, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    return fd < 0 ? neg() : fd;
}

// -- The forwarder: 127.0.0.1:3128 in a container, to the workspace's proxy on a Unix socket --

// A TCP listener on `addr` (in network order, as in_addr holds it) and `port`, non-blocking.
int32_t mg_tcp_listen(uint32_t addr, uint32_t port) {
    struct sockaddr_in sa = {.sin_family = AF_INET, .sin_port = htons((uint16_t)port), .sin_addr.s_addr = addr};
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    int one = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one) < 0 ||
        bind(fd, (struct sockaddr *)&sa, sizeof sa) < 0 || listen(fd, 1024) < 0) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

// A non-blocking connection to the Unix socket at `path`. -EAGAIN when its backlog is full.
int32_t mg_connect_nb(const uint8_t *path, size_t len) {
    const char *p = cstr(path, len);
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (p == NULL || len > sizeof addr.sun_path) return -EINVAL;
    memcpy(addr.sun_path, p, len);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return neg();
    if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
        int e = neg();
        close(fd);
        return e;
    }
    return fd;
}

// The port a TCP socket is bound to, or a negative errno.
int32_t mg_local_port(int32_t fd) {
    struct sockaddr_in sa;
    socklen_t len = sizeof sa;
    if (getsockname(fd, (struct sockaddr *)&sa, &len) < 0) return neg();
    if (sa.sin_family != AF_INET) return -EINVAL;
    return (int32_t)ntohs(sa.sin_port);
}

int32_t mg_shutdown_write(int32_t fd) { return shutdown(fd, SHUT_WR) < 0 ? neg() : 0; }

// A write to a socket whose reader is gone fails with EPIPE instead of ending the program.
int32_t mg_ignore_pipe(void) { return signal(SIGPIPE, SIG_IGN) == SIG_ERR ? neg() : 0; }

// Raises the soft limit on open files to `want`, or to the hard limit when that is lower.
int32_t mg_raise_nofile(int64_t want) {
    struct rlimit r;
    if (getrlimit(RLIMIT_NOFILE, &r) < 0) return neg();
    rlim_t to = (rlim_t)want;
    if (r.rlim_max != RLIM_INFINITY && to > r.rlim_max) to = r.rlim_max;
    if (r.rlim_cur != RLIM_INFINITY && r.rlim_cur >= to) return 0;
    r.rlim_cur = to;
    return setrlimit(RLIMIT_NOFILE, &r) < 0 ? neg() : 0;
}

// The soft limit on open files.
int64_t mg_nofile(void) {
    struct rlimit r;
    if (getrlimit(RLIMIT_NOFILE, &r) < 0) return neg();
    return r.rlim_cur == RLIM_INFINITY ? (int64_t)1 << 20 : (int64_t)r.rlim_cur;
}

// Starts a helper of the guest's own: in a session of its own, /dev/null as its input, the
// guest's own output and error, nothing else of the guest's open. Returns its pid or -errno.
int32_t mg_spawn_helper(const uint8_t *argv_blob, size_t argv_len, const uint8_t *env_blob, size_t env_len) {
    char **argv = split(argv_blob, argv_len);
    char **envp = split(env_blob, env_len);
    if (argv == NULL || envp == NULL || argv[0] == NULL) {
        free(argv);
        free(envp);
        return -EINVAL;
    }
    pid_t pid = fork();
    if (pid < 0) {
        int e = neg();
        free(argv);
        free(envp);
        return e;
    }
    if (pid == 0) {
        sigset_t none;
        sigemptyset(&none);
        sigprocmask(SIG_SETMASK, &none, NULL);
        for (int s = 1; s < NSIG; s++) {
            if (s != SIGKILL && s != SIGSTOP) signal(s, SIG_DFL);
        }
        setsid();
        int n = open("/dev/null", O_RDONLY);
        if (n >= 0 && n != 0) { dup2(n, 0); close(n); }
        if (syscall(SYS_close_range, 3U, ~0U, CLOSE_RANGE_CLOEXEC) < 0) {
            for (int fd = 3; fd < 4096; fd++) fcntl(fd, F_SETFD, FD_CLOEXEC);
        }
        execve(argv[0], argv, envp);
        _exit(127);
    }
    free(argv);
    free(envp);
    return (int32_t)pid;
}

// The pid of the process on the other end of a Unix socket, in this namespace.
int64_t mg_peer_pid(int32_t fd) {
    struct ucred cred;
    socklen_t n = sizeof cred;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) < 0) return neg();
    return (int64_t)cred.pid;
}

// One process, not its group.
int32_t mg_kill(int32_t pid, int32_t sig) {
    if (pid <= 0) return -EINVAL;
    return kill(pid, sig) < 0 ? neg() : 0;
}

// A non-blocking inotify instance.
int32_t mg_inotify(void) {
    int fd = syscall(SYS_inotify_init1, 04000 | 02000000);  // IN_NONBLOCK | IN_CLOEXEC
    return fd < 0 ? neg() : fd;
}

// Watches the directory open as `dirfd`, through /proc/self/fd, so no path is ever too long and
// what is watched is the directory that was opened, not whatever a path names by now.
int32_t mg_inotify_add(int32_t ino, int32_t dirfd, uint32_t mask) {
    char p[64];
    snprintf(p, sizeof p, "/proc/self/fd/%d", dirfd);
    long wd = syscall(SYS_inotify_add_watch, ino, p, mask);
    return wd < 0 ? neg() : (int32_t)wd;
}

// Makes this process the one to give way: the lowest CPU priority, idle I/O, and the first the
// kernel ends when memory runs out, so neither the guest nor the agent is.
int32_t mg_give_way(int32_t oom_adj) {
    int e = 0;
    if (setpriority(PRIO_PROCESS, 0, 19) < 0) e = neg();
    // ioprio_set(IOPRIO_WHO_PROCESS, 0, IOPRIO_PRIO_VALUE(IOPRIO_CLASS_IDLE, 0))
    if (syscall(SYS_ioprio_set, 1, 0, (3 << 13)) < 0 && e == 0) e = neg();
    char text[16];
    int n = snprintf(text, sizeof text, "%d", oom_adj);
    int fd = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
    if (fd >= 0) {
        if (write(fd, text, (size_t)n) != n && e == 0) e = neg();
        close(fd);
    }
    return e;
}

// The machine's architecture, as uname says it.
int32_t mg_machine(uint8_t *buf, size_t len) {
    struct utsname u;
    if (uname(&u) < 0) return neg();
    size_t n = strlen(u.machine);
    if (n > len) n = len;
    memcpy(buf, u.machine, n);
    return (int32_t)n;
}

// Changes owner and group of `path` (follows no symlinks). Returns 0 or -errno.
int32_t mg_chown(const uint8_t *path, size_t len, uint32_t uid, uint32_t gid) {
    const char *p = cstr(path, len);
    if (p == NULL) return -EINVAL;
    return lchown(p, (uid_t)uid, (gid_t)gid) < 0 ? neg() : 0;
}
