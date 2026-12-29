// A workspace's own network, and the jail its monitor runs in. Behind `linux.Sys`. Each call
// returns a value or -errno. The child that becomes the monitor allocates nothing after fork.
//
//   keeper --fork--> M: a new user and network namespace with lo and tap0 alone, the
//   proxy's listeners bound in it and sent back, nft's rules loaded; then, once the keeper says
//   "go" (it has recorded M's pid), every capability dropped, no_new_privs, and exec.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/capability.h>
#include <linux/if_tun.h>
#include <linux/netfilter_ipv4.h>
#include <linux/securebits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef PR_CAP_AMBIENT
#define PR_CAP_AMBIENT 47
#define PR_CAP_AMBIENT_RAISE 2
#define PR_CAP_AMBIENT_CLEAR_ALL 4
#endif
#ifndef SYS_pidfd_open
#define SYS_pidfd_open 434
#endif
#ifndef SYS_pidfd_send_signal
#define SYS_pidfd_send_signal 424
#endif

static int neg(void) { return errno > 0 ? -errno : -EIO; }

static const char *cstr(const uint8_t *p, size_t n) {
    if (p == NULL || n == 0 || p[n - 1] != 0) return NULL;
    return (const char *)p;
}

// Up to `max` pointers into a blob of NUL-terminated strings, then NULL. No allocation.
static int split_into(const uint8_t *blob, size_t len, char **out, int max) {
    int k = 0;
    size_t at = 0;
    for (size_t i = 0; i < len; i++) {
        if (blob[i] == 0) {
            if (k >= max - 1) return -1;
            out[k++] = (char *)blob + at;
            at = i + 1;
        }
    }
    out[k] = NULL;
    return k;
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

static size_t put_u(char *out, unsigned long u) {
    char tmp[24];
    size_t k = 0, n = 0;
    do { tmp[k++] = (char)('0' + u % 10); u /= 10; } while (u > 0);
    while (k > 0) out[n++] = tmp[--k];
    return n;
}

// Writes `text` to the file at `path`, which exists.
static int write_file(const char *path, const char *text, size_t len) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return neg();
    ssize_t r = write(fd, text, len);
    int e = r == (ssize_t)len ? 0 : (r < 0 ? neg() : -EIO);
    close(fd);
    return e;
}

// "<id> <id> 1": the namespace's only id is the caller's own.
static int write_map(const char *path, unsigned long id) {
    char line[64];
    size_t n = put_u(line, id);
    line[n++] = ' ';
    n += put_u(line + n, id);
    memcpy(line + n, " 1\n", 3);
    return write_file(path, line, n + 3);
}

// The caller's own map at `from`, as an identity map for a namespace inside it, written to `to`.
static int copy_map(const char *from, const char *to) {
    char in[4096], out[4096];
    int fd = open(from, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return neg();
    ssize_t r = read(fd, in, sizeof in - 1);
    int e = r < 0 ? neg() : 0;
    close(fd);
    if (e < 0) return e;
    in[r] = 0;
    size_t n = 0;
    for (char *at = in; *at != 0;) {
        unsigned long id = strtoul(at, &at, 10);
        strtoul(at, &at, 10);
        unsigned long count = strtoul(at, &at, 10);
        while (*at == '\n' || *at == ' ') at++;
        if (n + 80 > sizeof out) return -E2BIG;
        n += put_u(out + n, id);
        out[n++] = ' ';
        n += put_u(out + n, id);
        out[n++] = ' ';
        n += put_u(out + n, count);
        out[n++] = '\n';
    }
    return write_file(to, out, n);
}

// Root's helper, forked before M leaves root's user namespace: once M has left, it gives M's new
// one every id root has. With root's id alone, M could not pass a directory another user keeps
// private on the way to a file the monitor needs. `go` is the pipe M speaks on.
static pid_t fork_mapper(int go[2]) {
    if (pipe2(go, O_CLOEXEC) < 0) return -1;
    pid_t m = getpid();
    pid_t h = fork();
    if (h != 0) return h;
    close(go[1]);
    char c;
    if (read(go[0], &c, 1) != 1) _exit(1);
    char path[64];
    memcpy(path, "/proc/", 6);
    size_t k = 6 + put_u(path + 6, (unsigned long)m);
    memcpy(path + k, "/uid_map", 9);
    int e = copy_map("/proc/self/uid_map", path);
    memcpy(path + k, "/gid_map", 9);
    if (e == 0) e = copy_map("/proc/self/gid_map", path);
    _exit(e == 0 ? 0 : -e);
}

// ---- The guest link. ----

#define HOST_ADDR "10.200.0.1"
#define HOST_MASK "255.255.255.252"
#define TAP_NAME "tap0"

static int set_addr(int s, const char *name, unsigned long req, const char *addr) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
    sin->sin_family = AF_INET;
    if (inet_pton(AF_INET, addr, &sin->sin_addr) != 1) return -EINVAL;
    return ioctl(s, req, &ifr) < 0 ? neg() : 0;
}

static int link_up(int s, const char *name) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    if (ioctl(s, SIOCGIFFLAGS, &ifr) < 0) return neg();
    ifr.ifr_flags |= IFF_UP;
    return ioctl(s, SIOCSIFFLAGS, &ifr) < 0 ? neg() : 0;
}

// tap0, the guest's cable: IFF_TAP | IFF_NO_PI | IFF_VNET_HDR, 10.200.0.1/30, MTU 1500, up.
static int make_tap(int *tap_out) {
    int tap = open("/dev/net/tun", O_RDWR | O_CLOEXEC);
    if (tap < 0) return neg();
    struct ifreq ifr;
    memset(&ifr, 0, sizeof ifr);
    strncpy(ifr.ifr_name, TAP_NAME, IFNAMSIZ - 1);
    ifr.ifr_flags = IFF_TAP | IFF_NO_PI | IFF_VNET_HDR;
    if (ioctl(tap, TUNSETIFF, &ifr) < 0) {
        int e = neg();
        close(tap);
        return e;
    }
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) return neg();
    int e = set_addr(s, TAP_NAME, SIOCSIFADDR, HOST_ADDR);
    if (e == 0) e = set_addr(s, TAP_NAME, SIOCSIFNETMASK, HOST_MASK);
    if (e == 0) {
        memset(&ifr, 0, sizeof ifr);
        strncpy(ifr.ifr_name, TAP_NAME, IFNAMSIZ - 1);
        ifr.ifr_mtu = 1500;
        if (ioctl(s, SIOCSIFMTU, &ifr) < 0) e = neg();
    }
    if (e == 0) e = link_up(s, TAP_NAME);
    close(s);
    if (e < 0) {
        close(tap);
        return e;
    }
    *tap_out = tap;
    return 0;
}

// The proxy's listeners, bound in the calling network namespace on 10.200.0.1: UDP then TCP on
// ports[0] (DNS), then TCP on ports[1], ports[2], ports[3]. `out` gets five descriptors.
static int make_listeners(const uint16_t *ports, int *out) {
    for (int i = 0; i < 5; i++) out[i] = -1;
    for (int i = 0; i < 5; i++) {
        int udp = i == 0;
        int fd = socket(AF_INET, (udp ? SOCK_DGRAM : SOCK_STREAM) | SOCK_CLOEXEC, 0);
        if (fd < 0) goto fail;
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        struct sockaddr_in a;
        memset(&a, 0, sizeof a);
        a.sin_family = AF_INET;
        a.sin_port = htons(ports[i == 0 ? 0 : i - 1]);
        inet_pton(AF_INET, HOST_ADDR, &a.sin_addr);
        out[i] = fd;
        if (bind(fd, (struct sockaddr *)&a, sizeof a) < 0) goto fail;
        if (!udp && listen(fd, 1024) < 0) goto fail;
    }
    return 0;
fail:;
    int e = neg();
    for (int i = 0; i < 5; i++) if (out[i] >= 0) close(out[i]);
    return e;
}

// Sends `text` and the descriptors `fds` as one message on `sock`.
static int send_with(int sock, const char *text, size_t len, const int *fds, int n) {
    struct iovec io = {.iov_base = (void *)text, .iov_len = len};
    char cbuf[CMSG_SPACE(sizeof(int) * 16)];
    memset(cbuf, 0, sizeof cbuf);
    struct msghdr m = {.msg_iov = &io, .msg_iovlen = 1};
    if (n > 0) {
        if (n > 16) return -EINVAL;
        m.msg_control = cbuf;
        m.msg_controllen = CMSG_SPACE(sizeof(int) * (size_t)n);
        struct cmsghdr *c = CMSG_FIRSTHDR(&m);
        c->cmsg_level = SOL_SOCKET;
        c->cmsg_type = SCM_RIGHTS;
        c->cmsg_len = CMSG_LEN(sizeof(int) * (size_t)n);
        memcpy(CMSG_DATA(c), fds, sizeof(int) * (size_t)n);
    }
    ssize_t r;
    do { r = sendmsg(sock, &m, MSG_NOSIGNAL); } while (r < 0 && errno == EINTR);
    return r < 0 ? neg() : 0;
}

// In M: says why it stops, and stops.
static void fail_out(int sock, const char *what, int err) {
    char line[256];
    size_t n = 0;
    memcpy(line, "fail ", 5);
    n = 5;
    size_t w = strlen(what);
    if (w > 200) w = 200;
    memcpy(line + n, what, w);
    n += w;
    memcpy(line + n, ": errno ", 8);
    n += 8;
    n += put_u(line + n, (unsigned long)(err < 0 ? -err : err));
    send_with(sock, line, n, NULL, 0);
    _exit(1);
}

// Runs `nft -f -` on `rules` with CAP_NET_ADMIN raised into its ambient set, since it runs as a
// user that is not root in the namespace. Its error text, cut short, goes into `why`.
static int run_nft(char **argv, const uint8_t *rules, size_t rules_n, char *why, size_t why_max) {
    int in[2], err[2];
    if (pipe2(in, O_CLOEXEC) < 0) return neg();
    if (pipe2(err, O_CLOEXEC) < 0) return neg();
    pid_t n = fork();
    if (n < 0) return neg();
    if (n == 0) {
        dup2(in[0], 0);
        dup2(err[1], 1);
        dup2(err[1], 2);
        struct __user_cap_header_struct h = {.version = _LINUX_CAPABILITY_VERSION_3, .pid = 0};
        struct __user_cap_data_struct d[2];
        memset(d, 0, sizeof d);
        if (syscall(SYS_capget, &h, d) == 0) {
            d[0].inheritable |= 1U << CAP_NET_ADMIN;
            syscall(SYS_capset, &h, d);
            prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_NET_ADMIN, 0, 0);
        }
        execve(argv[0], argv, (char *[]){NULL});
        _exit(127);
    }
    close(in[0]);
    close(err[1]);
    // A refusal before it reads its input breaks the pipe: the exit status says why.
    signal(SIGPIPE, SIG_IGN);
    size_t at = 0;
    while (at < rules_n) {
        ssize_t r = write(in[1], rules + at, rules_n - at);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        at += (size_t)r;
    }
    close(in[1]);
    size_t got = 0;
    for (;;) {
        char tmp[256];
        ssize_t r = read(err[0], tmp, sizeof tmp);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        for (ssize_t i = 0; i < r && got + 1 < why_max; i++) {
            char c = tmp[i];
            why[got++] = (c >= 0x20 && c < 0x7f) ? c : ' ';
        }
    }
    why[got] = 0;
    close(err[0]);
    int st = 0;
    while (waitpid(n, &st, 0) < 0 && errno == EINTR) {}
    if (WIFEXITED(st) && WEXITSTATUS(st) == 127) return -ENOENT;
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) return -EPERM;
    if (at < rules_n) return -EPIPE;
    return 0;
}

static int read_cap_last(void) {
    int fd = open("/proc/sys/kernel/cap_last_cap", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 40;
    char b[16];
    ssize_t r = read(fd, b, sizeof b - 1);
    close(fd);
    if (r <= 0) return 40;
    int v = 0;
    for (ssize_t i = 0; i < r && b[i] >= '0' && b[i] <= '9'; i++) v = v * 10 + (b[i] - '0');
    return v > 0 && v < 64 ? v : 40;
}

// Every capability gone from every set, the root exceptions off and locked, no_new_privs on.
// `plant` leaves the bounding set as it was, for the test that the keeper's check catches it.
static int drop_all(int plant) {
    unsigned long bits = SECBIT_KEEP_CAPS_LOCKED | SECBIT_NO_SETUID_FIXUP | SECBIT_NO_SETUID_FIXUP_LOCKED |
                         SECBIT_NOROOT | SECBIT_NOROOT_LOCKED | SECBIT_NO_CAP_AMBIENT_RAISE |
                         SECBIT_NO_CAP_AMBIENT_RAISE_LOCKED;
    if (prctl(PR_SET_SECUREBITS, bits, 0, 0, 0) < 0) return neg();
    int last = read_cap_last();
    if (!plant) {
        for (int c = 0; c <= last; c++) {
            if (prctl(PR_CAPBSET_DROP, c, 0, 0, 0) < 0 && errno != EINVAL) return neg();
        }
    }
    if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) < 0) return neg();
    struct __user_cap_header_struct h = {.version = _LINUX_CAPABILITY_VERSION_3, .pid = 0};
    struct __user_cap_data_struct d[2];
    memset(d, 0, sizeof d);
    if (syscall(SYS_capset, &h, d) < 0) return neg();
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return neg();
    if (plant) return 0;
    // Read back before exec: the keeper reads /proc/<pid>/status again after it.
    memset(d, 0, sizeof d);
    if (syscall(SYS_capget, &h, d) < 0) return neg();
    for (int i = 0; i < 2; i++) {
        if (d[i].effective || d[i].permitted || d[i].inheritable) return -EPERM;
    }
    for (int c = 0; c <= last; c++) {
        if (prctl(PR_CAPBSET_READ, c, 0, 0, 0) == 1) return -EPERM;
    }
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) return -EPERM;
    return 0;
}

// ---- The monitor's file tree. ----
//
// Landlock keeps a monitor from opening files, not from connecting to Unix sockets, and it runs
// as the node's user: with the host's tree it could reach Docker's socket, which is root on the
// host, or the user's session bus. So its root is a tmpfs holding only the paths it needs.

#define BASE "/tmp"

// Makes every directory above `path`, which starts with '/', and `path` itself when `dir`.
static int make_above(const char *path, int dir) {
    char p[PATH_MAX];
    size_t n = strlen(path);
    if (n == 0 || n >= sizeof p || path[0] != '/') return -EINVAL;
    memcpy(p, path, n + 1);
    for (size_t i = 1; i <= n; i++) {
        if (p[i] != '/' && p[i] != 0) continue;
        if (p[i] == 0 && !dir) break;
        char was = p[i];
        p[i] = 0;
        if (mkdir(p, 0755) < 0 && errno != EEXIST) return neg();
        p[i] = was;
    }
    return 0;
}

// The flags a user namespace may not clear on a mount it inherited, as mount(2) takes them.
static unsigned long kept_flags(const char *path) {
    struct statvfs v;
    unsigned long f = 0;
    if (statvfs(path, &v) < 0) return MS_NOSUID | MS_NODEV | MS_NOEXEC;
    if (v.f_flag & ST_RDONLY) f |= MS_RDONLY;
    if (v.f_flag & ST_NOSUID) f |= MS_NOSUID;
    if (v.f_flag & ST_NODEV) f |= MS_NODEV;
    if (v.f_flag & ST_NOEXEC) f |= MS_NOEXEC;
    if (v.f_flag & ST_NOATIME) f |= MS_NOATIME;
    if (v.f_flag & ST_NODIRATIME) f |= MS_NODIRATIME;
    if (v.f_flag & ST_RELATIME) f |= MS_RELATIME;
    return f;
}

// Makes a root of `paths` alone, each "r<path>" or "w<path>", and enters it. `what` says which
// step or path failed.
static int enter_tree(char **paths, int n, const char **what) {
    static char real[64][PATH_MAX];
    int e;
    *what = "too many paths";
    if (n < 1 || n > 64) return -EINVAL;
    // Resolved while the host's tree is the root: a link in it would mean something else later.
    for (int i = 0; i < n; i++) {
        *what = paths[i] + 1;
        if (paths[i][1] != '/' || realpath(paths[i] + 1, real[i]) == NULL) return errno > 0 ? neg() : -EINVAL;
    }
    *what = "a private mount namespace";
    if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) < 0) return neg();
    *what = "a tmpfs on " BASE;
    if (mount("mend-jail", BASE, "tmpfs", MS_NOSUID | MS_NODEV, "size=1m,mode=0755") < 0) return neg();
    *what = "the new root";
    if (mkdir(BASE "/old", 0700) < 0 || mkdir(BASE "/new", 0755) < 0) return neg();
    if (chdir(BASE) < 0 || syscall(SYS_pivot_root, ".", "old") < 0 || chdir("/") < 0) return neg();
    if (mount("/new", "/new", NULL, MS_BIND, NULL) < 0) return neg();
    for (int i = 0; i < n; i++) {
        *what = paths[i] + 1;
        char from[PATH_MAX + 8], to[PATH_MAX + 8];
        if (strlen(real[i]) + 5 > sizeof from || strlen(paths[i]) + 5 > sizeof to) return -ENAMETOOLONG;
        memcpy(from, "/old", 4);
        strcpy(from + 4, real[i]);
        memcpy(to, "/new", 4);
        strcpy(to + 4, paths[i] + 1);
        struct stat st;
        if (stat(from, &st) < 0) return neg();
        int dir = S_ISDIR(st.st_mode);
        if ((e = make_above(to, dir)) < 0) return e;
        if (!dir) {
            int fd = open(to, O_WRONLY | O_CREAT | O_CLOEXEC, 0600);
            if (fd < 0) return neg();
            close(fd);
        }
        if (mount(from, to, NULL, MS_BIND | (dir ? MS_REC : 0), NULL) < 0) return neg();
        if (paths[i][0] != 'w' && mount(NULL, to, NULL, MS_REMOUNT | MS_BIND | MS_RDONLY | kept_flags(to), NULL) < 0) return neg();
    }
    *what = "leaving the host's tree";
    if (umount2("/old", MNT_DETACH) < 0) return neg();
    if (mount(NULL, "/new", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID | MS_NODEV, NULL) < 0) return neg();
    if (chdir("/new") < 0 || syscall(SYS_pivot_root, ".", ".") < 0) return neg();
    if (umount2(".", MNT_DETACH) < 0 || chdir("/") < 0) return neg();
    return 0;
}

// The order of `ids`: [kvm_gid or -1, plant, root]. `paths` is the monitor's whole file tree: see
// `enter_tree`.
//
// Starts M (see the top of this file). `out` gets [pid, the keeper's end of the channel to M,
// the read end of M's output]. On the channel M sends "ready" with the five listeners, or
// "fail <what>: errno N"; then waits for one byte; then execs, which closes the channel. A
// keeper that dies before it sends the byte takes M with it: M never runs the monitor unrecorded.
int32_t lx_start_jailed(const uint8_t *argv_blob, size_t argv_len, const uint8_t *env_blob, size_t env_len,
                        const uint8_t *nft_blob, size_t nft_len, const uint8_t *rules, size_t rules_n,
                        const uint16_t *ports, size_t ports_n, const int32_t *ids, size_t ids_n,
                        const uint8_t *paths_blob, size_t paths_len, int32_t *out, size_t out_n) {
    if (ports_n < 4 || ids_n < 3 || out_n < 3) return -EINVAL;
    char *argv[256], *envp[256], *nft_argv[16], *paths[65];
    int paths_n = split_into(paths_blob, paths_len, paths, 65);
    if (paths_n < 1) return -EINVAL;
    if (split_into(argv_blob, argv_len, argv, 256) < 1) return -EINVAL;
    if (split_into(env_blob, env_len, envp, 256) < 0) return -EINVAL;
    if (split_into(nft_blob, nft_len, nft_argv, 16) < 1) return -EINVAL;
    int sp[2], con[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sp) < 0) return neg();
    if (pipe2(con, O_CLOEXEC) < 0) {
        int e = neg();
        close(sp[0]);
        close(sp[1]);
        return e;
    }
    uid_t uid = geteuid();
    gid_t gid = getegid();
    pid_t m = fork();
    if (m < 0) {
        int e = neg();
        close(sp[0]); close(sp[1]); close(con[0]); close(con[1]);
        return e;
    }
    if (m != 0) {
        close(sp[1]);
        close(con[1]);
        out[0] = m;
        out[1] = sp[0];
        out[2] = con[0];
        return 0;
    }
    // M.
    int ch = sp[1];
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    for (int s = 1; s < NSIG; s++) {
        if (s != SIGKILL && s != SIGSTOP) signal(s, SIG_DFL);
    }
    // M dies with its keeper until it execs: a keeper killed now leaves nothing behind.
    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    if (getppid() == 1) _exit(1);
    int null_fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    if (null_fd < 0) fail_out(ch, "/dev/null", errno);
    dup2(null_fd, 0);
    dup2(con[1], 1);
    dup2(con[1], 2);
    if (ids[2] != 0) {
        // Root: one supplementary group, kvm's, or none.
        gid_t g = (gid_t)ids[0];
        if (setgroups(ids[0] >= 0 ? 1 : 0, &g) < 0) fail_out(ch, "setgroups", errno);
    }
    int left[2] = {-1, -1};
    pid_t mapper = -1;
    if (ids[2] != 0 && (mapper = fork_mapper(left)) < 0) fail_out(ch, "fork", errno);
    if (unshare(CLONE_NEWUSER | CLONE_NEWNET | CLONE_NEWNS) < 0) fail_out(ch, "unshare a user, network and mount namespace", errno);
    int e = write_file("/proc/self/setgroups", "deny", 4);
    if (e < 0 && e != -ENOENT) fail_out(ch, "/proc/self/setgroups", -e);
    if (mapper > 0) {
        put_all(left[1], "g", 1);
        close(left[0]);
        close(left[1]);
        int mst = 0;
        while (waitpid(mapper, &mst, 0) < 0 && errno == EINTR) {}
        if (!WIFEXITED(mst) || WEXITSTATUS(mst) != 0) fail_out(ch, "map root's ids", WIFEXITED(mst) ? WEXITSTATUS(mst) : EIO);
    } else {
        if ((e = write_map("/proc/self/uid_map", uid)) < 0) fail_out(ch, "uid_map", -e);
        if ((e = write_map("/proc/self/gid_map", gid)) < 0) fail_out(ch, "gid_map", -e);
    }
    int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (s < 0) fail_out(ch, "socket", errno);
    if ((e = link_up(s, "lo")) < 0) fail_out(ch, "bring up lo", -e);
    close(s);
    int tap = -1;
    if ((e = make_tap(&tap)) < 0) fail_out(ch, "make tap0", -e);
    // IPv6 is off on the link; the rules drop it as well.
    struct stat st;
    if (stat("/proc/sys/net/ipv6", &st) == 0) {
        const char *v6[] = {"/proc/sys/net/ipv6/conf/all/disable_ipv6", "/proc/sys/net/ipv6/conf/default/disable_ipv6",
                            "/proc/sys/net/ipv6/conf/" TAP_NAME "/disable_ipv6"};
        for (int i = 0; i < 3; i++) {
            if ((e = write_file(v6[i], "1", 1)) < 0) fail_out(ch, v6[i], -e);
        }
    }
    if ((e = write_file("/proc/sys/net/ipv4/ip_forward", "0", 1)) < 0) fail_out(ch, "ip_forward", -e);
    int ls[5];
    if ((e = make_listeners(ports, ls)) < 0) fail_out(ch, "bind the proxy's listeners", -e);
    char why[200];
    why[0] = 0;
    e = run_nft(nft_argv, rules, rules_n, why, sizeof why);
    if (e < 0) {
        char what[260];
        size_t n = 0;
        const char *head = e == -ENOENT ? "cannot run nft " : "nft refused the rules: ";
        memcpy(what, head, strlen(head));
        n = strlen(head);
        size_t w = strlen(e == -ENOENT ? nft_argv[0] : why);
        if (w > 190) w = 190;
        memcpy(what + n, e == -ENOENT ? nft_argv[0] : why, w);
        what[n + w] = 0;
        fail_out(ch, what, -e);
    }
    // After nft, which needs the host's tree to run.
    const char *step = "";
    if ((e = enter_tree(paths, paths_n, &step)) < 0) {
        char what[260];
        const char *head = "make the monitor's file tree: ";
        size_t n = strlen(head), w = strlen(step);
        if (w > 200) w = 200;
        memcpy(what, head, n);
        memcpy(what + n, step, w);
        what[n + w] = 0;
        fail_out(ch, what, -e);
    }
    if ((e = send_with(ch, "ready", 5, ls, 5)) < 0) fail_out(ch, "send the listeners", -e);
    for (int i = 0; i < 5; i++) close(ls[i]);
    char go = 0;
    ssize_t r;
    do { r = read(ch, &go, 1); } while (r < 0 && errno == EINTR);
    if (r != 1 || go != 'g') _exit(1);
    // The TAP at 3, the channel at 4 until exec, nothing else beyond the three streams.
    if (tap != 3) {
        if (ch == 3) {
            int moved = fcntl(ch, F_DUPFD_CLOEXEC, 5);
            if (moved < 0) fail_out(ch, "dup", errno);
            ch = moved;
        }
        if (dup2(tap, 3) < 0) fail_out(ch, "dup2 tap", errno);
    } else {
        fcntl(3, F_SETFD, 0);
    }
    if (ch != 4) {
        if (dup3(ch, 4, O_CLOEXEC) < 0) fail_out(ch, "dup3", errno);
        ch = 4;
    }
    if (syscall(SYS_close_range, 5U, ~0U, 0U) != 0) {
        for (int fd = 5; fd < 65536; fd++) close(fd);
    }
    if ((e = drop_all(ids[1] != 0)) < 0) fail_out(ch, "drop privileges", -e);
    // From here the monitor outlives its keeper.
    prctl(PR_SET_PDEATHSIG, 0, 0, 0, 0);
    execve(argv[0], argv, envp);
    fail_out(ch, "exec the monitor", errno);
    return 0;
}

// Binds the proxy's listeners again in the network namespace of the process `pidfd` names, for
// a monitor whose keeper is gone. A child enters the namespaces, since setns of a user
// namespace needs a single thread. `out` gets five descriptors.
int32_t lx_listen_in(int32_t pidfd, const uint16_t *ports, size_t ports_n, int32_t *out, size_t out_n) {
    if (ports_n < 4 || out_n < 5) return -EINVAL;
    int sp[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sp) < 0) return neg();
    pid_t c = fork();
    if (c < 0) {
        int e = neg();
        close(sp[0]);
        close(sp[1]);
        return e;
    }
    if (c == 0) {
        close(sp[0]);
        if (setns(pidfd, CLONE_NEWUSER | CLONE_NEWNET) < 0) fail_out(sp[1], "enter the workspace's namespaces", errno);
        int ls[5];
        int e = make_listeners(ports, ls);
        if (e < 0) fail_out(sp[1], "bind the proxy's listeners", -e);
        send_with(sp[1], "ready", 5, ls, 5);
        _exit(0);
    }
    close(sp[1]);
    char text[300];
    int fds[5];
    int32_t n = 0;
    struct iovec io = {.iov_base = text, .iov_len = sizeof text - 1};
    char cbuf[CMSG_SPACE(sizeof(int) * 5)];
    struct msghdr m = {.msg_iov = &io, .msg_iovlen = 1, .msg_control = cbuf, .msg_controllen = sizeof cbuf};
    ssize_t r;
    do { r = recvmsg(sp[0], &m, MSG_CMSG_CLOEXEC); } while (r < 0 && errno == EINTR);
    int e = r < 0 ? neg() : 0;
    close(sp[0]);
    int st;
    while (waitpid(c, &st, 0) < 0 && errno == EINTR) {}
    if (e < 0) return e;
    struct cmsghdr *h = CMSG_FIRSTHDR(&m);
    if (h != NULL && h->cmsg_type == SCM_RIGHTS) {
        n = (int32_t)((h->cmsg_len - CMSG_LEN(0)) / sizeof(int));
        memcpy(fds, CMSG_DATA(h), sizeof(int) * (size_t)(n > 5 ? 5 : n));
    }
    if (r < 5 || memcmp(text, "ready", 5) != 0 || n != 5) {
        for (int i = 0; i < n && i < 5; i++) close(fds[i]);
        // The child's "fail <what>: errno N": its errno is the answer.
        int err = 0;
        if (r > 0) {
            text[r] = 0;
            const char *at = strstr(text, "errno ");
            if (at != NULL) for (at += 6; *at >= '0' && *at <= '9'; at++) err = err * 10 + (*at - '0');
        }
        return err > 0 ? -err : -EPERM;
    }
    for (int i = 0; i < 5; i++) out[i] = fds[i];
    return 0;
}

// ---- Descriptors between processes. ----

// Sends `text` with the descriptors `fds` on the Unix socket `sock`.
int32_t lx_send_fds(int32_t sock, const int32_t *fds, size_t n, const uint8_t *text, size_t len) {
    if (len == 0) return -EINVAL;
    return send_with(sock, (const char *)text, len, fds, (int)n);
}

// One message from `sock` within `ms`: its text into `buf`, its descriptors (close-on-exec)
// into `fds`. `got` gets [text length, descriptor count]. Returns 0, -EAGAIN when none came,
// or -errno. A message whose descriptors do not fit has them all closed and fails.
int32_t lx_recv_fds(int32_t sock, uint8_t *buf, size_t len, int32_t *fds, size_t max, int32_t *got, size_t got_n, int32_t ms) {
    if (got_n < 2 || max > 16) return -EINVAL;
    struct pollfd pf = {.fd = sock, .events = POLLIN};
    int pr;
    do { pr = poll(&pf, 1, ms); } while (pr < 0 && errno == EINTR);
    if (pr < 0) return neg();
    if (pr == 0) return -EAGAIN;
    struct iovec io = {.iov_base = buf, .iov_len = len};
    char cbuf[CMSG_SPACE(sizeof(int) * 16)];
    struct msghdr m = {.msg_iov = &io, .msg_iovlen = 1, .msg_control = cbuf, .msg_controllen = sizeof cbuf};
    ssize_t r;
    do { r = recvmsg(sock, &m, MSG_CMSG_CLOEXEC | MSG_DONTWAIT); } while (r < 0 && errno == EINTR);
    if (r < 0) return errno == EAGAIN ? -EAGAIN : neg();
    int n = 0;
    for (struct cmsghdr *h = CMSG_FIRSTHDR(&m); h != NULL; h = CMSG_NXTHDR(&m, h)) {
        if (h->cmsg_level != SOL_SOCKET || h->cmsg_type != SCM_RIGHTS) continue;
        int k = (int)((h->cmsg_len - CMSG_LEN(0)) / sizeof(int));
        int *in = (int *)CMSG_DATA(h);
        for (int i = 0; i < k; i++) {
            if ((size_t)n < max) fds[n++] = in[i];
            else close(in[i]);
        }
    }
    if ((m.msg_flags & MSG_CTRUNC) != 0) {
        for (int i = 0; i < n; i++) close(fds[i]);
        return -EMSGSIZE;
    }
    got[0] = (int32_t)r;
    got[1] = n;
    return 0;
}

// Where a connection the kernel redirected was going, read from the connection's own network
// namespace: four address bytes and two port bytes, in network order. -ENOENT when it was not
// redirected.
int32_t lx_original_dst(int32_t fd, uint8_t *out, size_t out_n) {
    if (out_n < 6) return -EINVAL;
    struct sockaddr_in a;
    socklen_t n = sizeof a;
    memset(&a, 0, sizeof a);
    if (getsockopt(fd, SOL_IP, SO_ORIGINAL_DST, &a, &n) < 0) return neg();
    if (a.sin_family != AF_INET) return -EAFNOSUPPORT;
    memcpy(out, &a.sin_addr, 4);
    memcpy(out + 4, &a.sin_port, 2);
    return 0;
}

// The uid of the process at the other end of a Unix socket.
int64_t lx_peer_uid(int32_t fd) {
    struct ucred cred;
    socklen_t n = sizeof cred;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) < 0) return neg();
    return (int64_t)cred.uid;
}

// The pid of the process at the other end of a Unix socket: for a connection made, the one that
// listens.
int64_t lx_peer_pid(int32_t fd) {
    struct ucred cred;
    socklen_t n = sizeof cred;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) < 0) return neg();
    return (int64_t)cred.pid;
}

int32_t lx_pidfd_open(int64_t pid) {
    long r = syscall(SYS_pidfd_open, (pid_t)pid, 0);
    return r < 0 ? neg() : (int32_t)r;
}

// Waits up to `ms` for any of `fds` to be ready. `ready[i]` gets its poll events.
int32_t lx_poll(const int32_t *fds, size_t n, int32_t *ready, size_t ready_n, int32_t ms) {
    if (n > 16 || ready_n < n) return -EINVAL;
    struct pollfd pf[16];
    for (size_t i = 0; i < n; i++) {
        pf[i].fd = fds[i];
        pf[i].events = POLLIN;
        pf[i].revents = 0;
    }
    int r;
    do { r = poll(pf, n, ms); } while (r < 0 && errno == EINTR);
    if (r < 0) return neg();
    for (size_t i = 0; i < n; i++) ready[i] = pf[i].revents;
    return r;
}

// Reaps the child `pid` once it has ended. out: [ended, signalled, code].
int32_t lx_reap(int64_t pid, int32_t *out, size_t out_n) {
    if (out_n < 3) return -EINVAL;
    int st = 0;
    pid_t r;
    do { r = waitpid((pid_t)pid, &st, WNOHANG); } while (r < 0 && errno == EINTR);
    if (r < 0) return neg();
    out[0] = r == (pid_t)pid;
    out[1] = WIFSIGNALED(st) ? 1 : 0;
    out[2] = WIFSIGNALED(st) ? WTERMSIG(st) : WEXITSTATUS(st);
    return 0;
}

// The most a console file holds before it becomes `<path>.1`.
#define CONSOLE_CAP (1024 * 1024)

// Copies what `in` has now to the console file `path`, keeping it to CONSOLE_CAP and one older
// file as large. Returns the bytes read, 0 at the end of the stream, -EAGAIN when nothing came.
int64_t lx_console_copy(int32_t in, const uint8_t *path_b, size_t path_n) {
    const char *path = cstr(path_b, path_n);
    if (path == NULL || path_n + 4 > 4096) return -EINVAL;
    static char buf[65536];
    ssize_t r;
    do { r = read(in, buf, sizeof buf); } while (r < 0 && errno == EINTR);
    if (r < 0) return errno == EAGAIN ? -EAGAIN : neg();
    if (r == 0) return 0;
    int out = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    struct stat st;
    if (out >= 0 && fstat(out, &st) == 0 && (size_t)st.st_size + (size_t)r > CONSOLE_CAP) {
        char older[4096];
        memcpy(older, path, path_n - 1);
        memcpy(older + path_n - 1, ".1", 3);
        close(out);
        if (rename(path, older) < 0) unlink(path);
        out = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    }
    // A full disk never stops the monitor: what cannot be kept is read and let go.
    if (out >= 0) {
        put_all(out, buf, (size_t)r);
        close(out);
    }
    return r;
}

int32_t lx_set_nonblocking(int32_t fd) {
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0) return neg();
    return fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0 ? neg() : 0;
}

// One process, never a group: 0 and negative pids name groups, and 1 is init.
int32_t lx_kill(int64_t pid, int32_t sig) {
    if (pid <= 1) return -EINVAL;
    return kill((pid_t)pid, sig) < 0 ? neg() : 0;
}

int32_t lx_pidfd_kill(int32_t pidfd, int32_t sig) {
    return syscall(SYS_pidfd_send_signal, pidfd, sig, NULL, 0) < 0 ? neg() : 0;
}

// Starts `argv` with `env` under init, in a session of its own, with stdin /dev/null, stdout and
// stderr appended to `log`, and no descriptor of the caller's. Returns its pid.
int64_t lx_spawn_detached(const uint8_t *argv_blob, size_t argv_len, const uint8_t *env_blob, size_t env_len,
                          const uint8_t *log_b, size_t log_n) {
    const char *log = cstr(log_b, log_n);
    char *argv[256], *envp[256];
    if (log == NULL || split_into(argv_blob, argv_len, argv, 256) < 1 || split_into(env_blob, env_len, envp, 256) < 0) return -EINVAL;
    int report[2];
    if (pipe2(report, O_CLOEXEC) < 0) return neg();
    pid_t a = fork();
    if (a < 0) {
        int e = neg();
        close(report[0]);
        close(report[1]);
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
        int w = report[1];
        int null_fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
        int log_fd = open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
        if (null_fd < 0 || log_fd < 0) {
            int32_t err = -errno;
            put_all(w, (const char *)&err, sizeof err);
            _exit(1);
        }
        dup2(null_fd, 0);
        dup2(log_fd, 1);
        dup2(log_fd, 2);
        if (w > 3) syscall(SYS_close_range, 3U, (unsigned)w - 1, 0U);
        syscall(SYS_close_range, (unsigned)w + 1, ~0U, 0U);
        int32_t pid = (int32_t)getpid();
        put_all(w, (const char *)&pid, sizeof pid);
        execve(argv[0], argv, envp);
        _exit(127);
    }
    close(report[1]);
    int st;
    while (waitpid(a, &st, 0) < 0 && errno == EINTR) {}
    int32_t got = 0;
    ssize_t r;
    do { r = read(report[0], &got, sizeof got); } while (r < 0 && errno == EINTR);
    close(report[0]);
    if (r != (ssize_t)sizeof got) return -ECHILD;
    return got;
}

// Whether the process at the other end of a Unix socket is in this process's own user
// namespace: 1 when it is, 0 when not, or -errno. A monitor shares the node's uid, so the uid
// alone does not keep it from a socket meant for the node; its user namespace does.
int32_t lx_peer_same_userns(int32_t fd) {
    struct ucred cred;
    socklen_t n = sizeof cred;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) < 0) return neg();
    char path[64];
    memcpy(path, "/proc/", 6);
    size_t k = 6 + put_u(path + 6, (unsigned long)cred.pid);
    memcpy(path + k, "/ns/user", 9);
    struct stat theirs, mine;
    if (stat(path, &theirs) < 0) return neg();
    if (stat("/proc/self/ns/user", &mine) < 0) return neg();
    return theirs.st_ino == mine.st_ino && theirs.st_dev == mine.st_dev ? 1 : 0;
}

// The group that owns the file at `path`, or -errno.
int64_t lx_file_gid(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL) return -EINVAL;
    struct stat st;
    if (stat(p, &st) < 0) return neg();
    return (int64_t)st.st_gid;
}

// Makes the directory `path` if it is not there, and leaves it 0700: only this user enters it.
int32_t lx_private_dir(const uint8_t *path_b, size_t path_n) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL) return -EINVAL;
    if (mkdir(p, 0700) < 0 && errno != EEXIST) return neg();
    struct stat st;
    if (lstat(p, &st) < 0) return neg();
    if (!S_ISDIR(st.st_mode)) return -ENOTDIR;
    return chmod(p, 0700) < 0 ? neg() : 0;
}

// Makes the directory `path` if it is not there and gives it `mode`; a link or a file there is
// refused. Its parent must exist.
int32_t lx_dir_mode(const uint8_t *path_b, size_t path_n, uint32_t mode) {
    const char *p = cstr(path_b, path_n);
    if (p == NULL || (mode & ~0777U) != 0) return -EINVAL;
    if (mkdir(p, 0700) < 0 && errno != EEXIST) return neg();
    struct stat st;
    if (lstat(p, &st) < 0) return neg();
    if (!S_ISDIR(st.st_mode)) return -ENOTDIR;
    return chmod(p, mode) < 0 ? neg() : 0;
}

#ifndef SO_RCVMARK
#define SO_RCVMARK 75
#endif

// Asks the kernel to say each datagram's mark when `fd` receives it (Linux 5.19 and later).
int32_t lx_want_marks(int32_t fd) {
    int one = 1;
    return setsockopt(fd, SOL_SOCKET, SO_RCVMARK, &one, sizeof one) < 0 ? neg() : 0;
}

// One datagram from `fd`, which does not block: its bytes into `buf`, and `meta` gets [length,
// sender's IPv4 address in host order, its port, the packet's mark]. -EAGAIN when none waits.
int64_t lx_recv_marked(int32_t fd, uint8_t *buf, size_t len, int64_t *meta, size_t meta_n) {
    if (meta_n < 4) return -EINVAL;
    struct sockaddr_in from;
    struct iovec io = {.iov_base = buf, .iov_len = len};
    char cbuf[CMSG_SPACE(sizeof(uint32_t)) * 2];
    struct msghdr m = {.msg_name = &from, .msg_namelen = sizeof from, .msg_iov = &io, .msg_iovlen = 1,
                       .msg_control = cbuf, .msg_controllen = sizeof cbuf};
    ssize_t r;
    do { r = recvmsg(fd, &m, MSG_DONTWAIT); } while (r < 0 && errno == EINTR);
    if (r < 0) return errno == EAGAIN ? -EAGAIN : neg();
    uint32_t mark = 0;
    for (struct cmsghdr *h = CMSG_FIRSTHDR(&m); h != NULL; h = CMSG_NXTHDR(&m, h)) {
        if (h->cmsg_level == SOL_SOCKET && h->cmsg_type == SO_MARK) memcpy(&mark, CMSG_DATA(h), sizeof mark);
    }
    meta[0] = r;
    meta[1] = from.sin_family == AF_INET ? (int64_t)ntohl(from.sin_addr.s_addr) : 0;
    meta[2] = from.sin_family == AF_INET ? ntohs(from.sin_port) : 0;
    meta[3] = mark;
    return r;
}
