// Self-jail for mend-egress, plus getifaddrs-based IPv6 host networks and kernel random bytes.
// Behind `linux.Sys`. Every function returns a value >= 0 or -errno.
//
// `mend-egress` is a single-threaded event loop that finishes every host filesystem read/bind
// (lock, config, CA roots PEM, listeners, admin socket, ports file) before serving a single byte.
// `lx_jail_egress` then moves it irreversibly into:
//   - PR_SET_DUMPABLE(0) and RLIMIT_CORE=0 (blocks core dumps, ptrace, /proc/<pid>/{mem,maps,fd,environ})
//   - a new user and mount namespace whose root is an empty, read-only, nosuid/nodev/noexec tmpfs
//     ("mend-egress-jail") with zero host bind mounts
//   - locked securebits, empty CapInh/CapPrm/CapEff/CapBnd/CapAmb, and PR_SET_NO_NEW_PRIVS=1
//   - an empty Landlock filesystem ruleset covering every ABI-supported FS access right (plus
//     abstract Unix socket and signal scoping on ABI >= 6)
//   - an arch-checked seccomp-BPF allowlist (SECCOMP_RET_KILL_PROCESS default), restricting
//     socket() to AF_INET/AF_INET6/AF_NETLINK and tgkill() to self
// and reads back live `/proc/self/status` and `/proc/self/mountinfo` via pre-opened fds before
// closing them, so Blood verifies the jail from inside (and the node verifies it from outside).
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <ifaddrs.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <linux/securebits.h>
#include <netinet/in.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef PR_CAP_AMBIENT
#define PR_CAP_AMBIENT 47
#define PR_CAP_AMBIENT_CLEAR_ALL 4
#endif
#ifndef SECCOMP_RET_KILL_PROCESS
#define SECCOMP_RET_KILL_PROCESS 0x80000000U
#endif
#ifndef SYS_landlock_create_ruleset
#define SYS_landlock_create_ruleset 444
#endif
#ifndef SYS_landlock_restrict_self
#define SYS_landlock_restrict_self 446
#endif

#if defined(__x86_64__)
#define LX_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define LX_AUDIT_ARCH AUDIT_ARCH_AARCH64
#else
#error "unsupported Linux architecture for mend-egress seccomp"
#endif

// Planted-fault bitflags for tests only; production passes 0.
#define LX_JAIL_PLANT_KEEP_CAPBND   (1U << 0)
#define LX_JAIL_PLANT_KEEP_DUMPABLE (1U << 1)
#define LX_JAIL_PLANT_NO_SECCOMP    (1U << 2)
#define LX_JAIL_PLANT_KEEP_MOUNT    (1U << 3)
#define LX_JAIL_PLANT_NO_LANDLOCK   (1U << 4)
// Probe-only bitflag: enter an `unshare -Ur`-equivalent user namespace (euid 0, setgroups=deny)
// before calling `lx_jail_egress`, matching rootless containers and nested-userns tests.
#define LX_JAIL_PROBE_UNSHARE_UR    (1U << 5)

static int jneg(void) { return errno > 0 ? -errno : -EIO; }

static void set_why(uint8_t *why_out, size_t why_max, const char *msg) {
    if (why_out == NULL || why_max == 0 || msg == NULL) return;
    size_t n = strlen(msg);
    if (n >= why_max) n = why_max - 1;
    memcpy(why_out, msg, n);
    why_out[n] = 0;
}

static size_t put_u_j(char *out, unsigned long u) {
    char tmp[24];
    size_t k = 0, n = 0;
    do { tmp[k++] = (char)('0' + u % 10); u /= 10; } while (u > 0);
    while (k > 0) out[n++] = tmp[--k];
    return n;
}

static int write_file_j(const char *path, const char *text, size_t len) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return jneg();
    ssize_t r = write(fd, text, len);
    int e = r == (ssize_t)len ? 0 : (r < 0 ? jneg() : -EIO);
    close(fd);
    return e;
}

static int write_id_map(const char *path, unsigned long id) {
    char line[64];
    size_t n = put_u_j(line, id);
    line[n++] = ' ';
    n += put_u_j(line + n, id);
    memcpy(line + n, " 1\n", 3);
    return write_file_j(path, line, n + 3);
}

static int read_cap_last_j(void) {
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

// Reads `fd` from offset 0 into `out` (up to `max` bytes). Returns length or -errno.
static ssize_t pread_all(int fd, uint8_t *out, size_t max) {
    if (out == NULL || max == 0) return 0;
    size_t total = 0;
    while (total < max) {
        ssize_t r = pread(fd, out + total, max - total, (off_t)total);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return jneg();
        if (r == 0) break;
        total += (size_t)r;
    }
    return (ssize_t)total;
}

// Cryptographically random bytes from the kernel (`getrandom(2)`). Returns 0 or -errno.
int32_t lx_random(uint8_t *out, size_t n) {
    if (out == NULL && n > 0) return -EINVAL;
    size_t done = 0;
    while (done < n) {
        ssize_t r = getrandom(out + done, n - done, 0);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return jneg();
        done += (size_t)r;
    }
    return 0;
}

// Counts leading 1-bits in a 16-byte IPv6 netmask (0..128).
static uint8_t ipv6_mask_prefix(const uint8_t mask[16]) {
    uint8_t bits = 0;
    for (int i = 0; i < 16; i++) {
        uint8_t b = mask[i];
        if (b == 0xFF) {
            bits += 8;
            continue;
        }
        for (int k = 7; k >= 0; k--) {
            if (b & (1U << k)) bits++;
            else return bits;
        }
        return bits;
    }
    return bits;
}

// Reads the host's IPv6 interface addresses and prefix lengths via `getifaddrs()` (AF_NETLINK
// RTM_GETADDR — zero `/proc` access, works inside an empty root tmpfs). Writes 17-byte records
// (16-byte IPv6 address + 1-byte prefix length) into `out` and returns the record count, or -errno.
int32_t lx_host_ipv6(uint8_t *out, size_t max_bytes) {
    struct ifaddrs *ifa = NULL;
    if (getifaddrs(&ifa) < 0) return jneg();
    int32_t count = 0;
    int err = 0;
    for (struct ifaddrs *p = ifa; p != NULL; p = p->ifa_next) {
        if (p->ifa_addr == NULL || p->ifa_addr->sa_family != AF_INET6) continue;
        if ((size_t)(count + 1) * 17 > max_bytes) {
            err = -ENOSPC;
            break;
        }
        const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)p->ifa_addr;
        uint8_t prefix = 128;
        if (p->ifa_netmask != NULL && p->ifa_netmask->sa_family == AF_INET6) {
            const struct sockaddr_in6 *m6 = (const struct sockaddr_in6 *)p->ifa_netmask;
            prefix = ipv6_mask_prefix(m6->sin6_addr.s6_addr);
        }
        memcpy(out + (size_t)count * 17, sin6->sin6_addr.s6_addr, 16);
        out[(size_t)count * 17 + 16] = prefix;
        count++;
    }
    freeifaddrs(ifa);
    return err < 0 ? err : count;
}

// Disables core dumps, ptrace, and `/proc/<pid>/{mem,maps,fd,environ}` reads for this process.
int32_t lx_set_undumpable(void) {
    if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0) return jneg();
    struct rlimit rl = {0, 0};
    if (setrlimit(RLIMIT_CORE, &rl) < 0) return jneg();
    return 0;
}

// Checks externally whether `/proc/<pid>/mem` is unreadable (EACCES/EPERM). Returns 1 if blocked,
// 0 if readable (closing immediately), or -errno on other errors (e.g. -ENOENT if pid is gone).
int32_t lx_mem_unreadable(int64_t pid) {
    if (pid <= 0) return -EINVAL;
    char path[64];
    memcpy(path, "/proc/", 6);
    size_t k = 6 + put_u_j(path + 6, (unsigned long)pid);
    memcpy(path + k, "/mem", 5);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        close(fd);
        return 0;
    }
    if (errno == EACCES || errno == EPERM) return 1;
    return jneg();
}

struct lx_landlock_attr {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

static int apply_landlock(void) {
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, 1U /* LANDLOCK_CREATE_RULESET_VERSION */);
    if (abi < 1) return jneg();
    uint64_t fs = 0x1FFFULL; // ABI v1: EXECUTE..MAKE_SYM
    if (abi >= 2) fs |= (1ULL << 13); // REFER
    if (abi >= 3) fs |= (1ULL << 14); // TRUNCATE
    if (abi >= 5) fs |= (1ULL << 15); // IOCTL_DEV
    struct lx_landlock_attr attr = { .handled_access_fs = fs, .handled_access_net = 0, .scoped = 0 };
    size_t sz = 8;
    if (abi >= 4) sz = 16;
    if (abi >= 6) {
        attr.scoped = (1ULL << 0) | (1ULL << 1); // ABSTRACT_UNIX_SOCKET | SIGNAL
        sz = 24;
    }
    long fd = syscall(SYS_landlock_create_ruleset, &attr, sz, 0U);
    if (fd < 0) return jneg();
    long r = syscall(SYS_landlock_restrict_self, (int)fd, 0U);
    int e = r < 0 ? jneg() : 0;
    close((int)fd);
    return e;
}

static int apply_seccomp(pid_t my_pid) {
    static const uint32_t allowed[] = {
        // Network & socket I/O (socket() itself is filtered by domain below).
        __NR_connect, __NR_bind, __NR_accept, __NR_accept4,
        __NR_getsockname, __NR_getpeername, __NR_getsockopt, __NR_setsockopt,
        __NR_sendto, __NR_recvfrom, __NR_sendmsg, __NR_recvmsg, __NR_shutdown,
        // Descriptor I/O & polling (already-open fds only; open/openat are denied).
        __NR_read, __NR_pread64, __NR_write, __NR_readv, __NR_writev,
        __NR_close, __NR_fcntl, __NR_ioctl,
#ifdef __NR_flock
        __NR_flock,
#endif
        __NR_epoll_ctl, __NR_epoll_pwait, __NR_ppoll,
#ifdef __NR_epoll_wait
        __NR_epoll_wait,
#endif
#ifdef __NR_epoll_pwait2
        __NR_epoll_pwait2,
#endif
#ifdef __NR_poll
        __NR_poll,
#endif
#ifdef __NR_fstat
        __NR_fstat,
#endif
        // Memory management.
        __NR_brk, __NR_mmap, __NR_munmap, __NR_mprotect, __NR_mremap, __NR_madvise,
        // Time, entropy, signals, sync, identity, exit.
        __NR_getrandom, __NR_clock_gettime,
#ifdef __NR_gettimeofday
        __NR_gettimeofday,
#endif
        __NR_rt_sigaction, __NR_rt_sigprocmask, __NR_rt_sigreturn, __NR_sigaltstack,
        __NR_restart_syscall, __NR_futex,
        __NR_getpid, __NR_gettid, __NR_getuid, __NR_geteuid, __NR_getgid, __NR_getegid,
        __NR_sched_yield, __NR_nanosleep, __NR_clock_nanosleep,
        __NR_exit, __NR_exit_group,
    };
    const size_t n_allowed = sizeof(allowed) / sizeof(allowed[0]);
    struct sock_filter f[160];
    size_t k = 0;

    // 1. Validate architecture (reject compat 32-bit / x32).
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, arch));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, LX_AUDIT_ARCH, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);

    // 2. Load syscall number.
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, nr));

    // 3. socket(domain, ...): allow only AF_INET, AF_INET6, AF_NETLINK (no AF_UNIX/AF_PACKET/AF_VSOCK).
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 9);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)(offsetof(struct seccomp_data, args[0]) + 4));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, args[0]));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 3, 0);
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 2, 0);
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_NETLINK, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    // 4. tgkill(tgid, tid, sig): allow self-only (for abort/trap reporting), never other processes.
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_tgkill, 0, 7);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)(offsetof(struct seccomp_data, args[0]) + 4));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, args[0]));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)my_pid, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    // 5. Unconditionally allowed syscalls.
    for (size_t i = 0; i < n_allowed; i++) {
        uint8_t jt = (uint8_t)(n_allowed - i); // skips remaining JEQs + RET_KILL to land on RET_ALLOW
        f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, allowed[i], jt, 0);
    }
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    struct sock_fprog prog = { .len = (unsigned short)k, .filter = f };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog, 0, 0) < 0) return jneg();
    return 0;
}

static int drop_caps_j(int cap_last, int plant_keep_capbnd) {
    unsigned long bits = SECBIT_KEEP_CAPS_LOCKED | SECBIT_NO_SETUID_FIXUP | SECBIT_NO_SETUID_FIXUP_LOCKED |
                         SECBIT_NOROOT | SECBIT_NOROOT_LOCKED | SECBIT_NO_CAP_AMBIENT_RAISE |
                         SECBIT_NO_CAP_AMBIENT_RAISE_LOCKED;
    if (prctl(PR_SET_SECUREBITS, bits, 0, 0, 0) < 0) return jneg();
    if (!plant_keep_capbnd) {
        for (int c = 0; c <= cap_last; c++) {
            if (prctl(PR_CAPBSET_DROP, c, 0, 0, 0) < 0 && errno != EINVAL) return jneg();
        }
    }
    if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) < 0) return jneg();
    struct __user_cap_header_struct h = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct d[2];
    memset(d, 0, sizeof d);
    if (syscall(SYS_capset, &h, d) < 0) return jneg();
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return jneg();
    return 0;
}

static int setgroups_is_denied(void) {
    char buf[16];
    int fd = open("/proc/self/setgroups", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n < 4) return 0;
    buf[n] = 0;
    return strncmp(buf, "deny", 4) == 0;
}

static int has_cap_setgid(void) {
    struct __user_cap_header_struct h = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct d[2];
    memset(d, 0, sizeof d);
    if (syscall(SYS_capget, &h, d) < 0) return 1;
    return (d[0].effective & (1U << 6 /* CAP_SETGID */)) != 0;
}

// Moves the current single-threaded process into the mend-egress jail and reads back live
// `/proc/self/status` and `/proc/self/mountinfo` (plus dumpable, nnp, landlock flags in `meta_out`).
// `meta_out` must hold at least 5 i32s: [status_len, mountinfo_len, dumpable, nnp, landlock_ok].
// Returns 0 on success (caller MUST still run the pure verifier on the read-back data), or -errno.
int32_t lx_jail_egress(uint32_t flags,
                       uint8_t *status_out, size_t status_max,
                       uint8_t *mountinfo_out, size_t mountinfo_max,
                       uint8_t *why_out, size_t why_max,
                       int32_t *meta_out, size_t meta_n) {
    if (meta_out == NULL || meta_n < 5) return -EINVAL;
    for (size_t i = 0; i < 5; i++) meta_out[i] = 0;
    set_why(why_out, why_max, "");

    uid_t uid = geteuid();
    gid_t gid = getegid();
    pid_t my_pid = getpid();
    int cap_last = read_cap_last_j();

    int proc_self = open("/proc/self", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (proc_self < 0) {
        set_why(why_out, why_max, "cannot open /proc/self before jailing");
        return jneg();
    }

    int e = 0;
    if (uid == 0) {
        if (setgroups(0, NULL) < 0) {
            int se = errno;
            // Inside a nested unprivileged user namespace (e.g. `unshare -Ur`, rootless Docker/
            // Podman) or a cap-dropped uid-0 process, euid is 0 but setgroups(2) returns EPERM
            // because `/proc/self/setgroups` is already "deny" or CAP_SETGID was dropped.
            if (!(se == EPERM && (setgroups_is_denied() || !has_cap_setgid()))) {
                e = se > 0 ? -se : -EIO;
                set_why(why_out, why_max, "setgroups(0) failed");
                close(proc_self);
                return e;
            }
        }
    }

    if (unshare(CLONE_NEWUSER | CLONE_NEWNS) < 0) {
        e = jneg();
        if (e == -EPERM) {
            set_why(why_out, why_max,
                    "unshare(CLONE_NEWUSER|CLONE_NEWNS) refused (EPERM): on Ubuntu 24.04 run "
                    "`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`");
        } else {
            set_why(why_out, why_max, "unshare(CLONE_NEWUSER|CLONE_NEWNS) failed");
        }
        close(proc_self);
        return e;
    }

    e = write_file_j("/proc/self/setgroups", "deny", 4);
    if (e < 0 && e != -ENOENT) {
        set_why(why_out, why_max, "writing /proc/self/setgroups failed");
        close(proc_self);
        return e;
    }
    if ((e = write_id_map("/proc/self/uid_map", uid)) < 0) {
        set_why(why_out, why_max, "writing /proc/self/uid_map failed");
        close(proc_self);
        return e;
    }
    if ((e = write_id_map("/proc/self/gid_map", gid)) < 0) {
        set_why(why_out, why_max, "writing /proc/self/gid_map failed");
        close(proc_self);
        return e;
    }

    // Set PR_SET_DUMPABLE(0) AFTER uid_map/gid_map (while dumpable=0, /proc/self/*_map is owned
    // by root and cannot be written), and BEFORE pivot_root/drop_caps/seccomp.
    if (!(flags & LX_JAIL_PLANT_KEEP_DUMPABLE)) {
        if ((e = lx_set_undumpable()) < 0) {
            set_why(why_out, why_max, "PR_SET_DUMPABLE(0) or RLIMIT_CORE=0 failed");
            close(proc_self);
            return e;
        }
    }

    // Empty read-only tmpfs root ("mend-egress-jail"), zero host bind mounts.
    if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) < 0) {
        e = jneg(); set_why(why_out, why_max, "mount MS_PRIVATE / failed"); close(proc_self); return e;
    }
    if (mount("mend-egress-jail", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, "size=64k,mode=0755") < 0) {
        e = jneg(); set_why(why_out, why_max, "mount tmpfs on /tmp failed"); close(proc_self); return e;
    }
    if (mkdir("/tmp/old", 0700) < 0 || mkdir("/tmp/new", 0755) < 0) {
        e = jneg(); set_why(why_out, why_max, "mkdir /tmp/old or /tmp/new failed"); close(proc_self); return e;
    }
    if (chdir("/tmp") < 0 || syscall(SYS_pivot_root, ".", "old") < 0 || chdir("/") < 0) {
        e = jneg(); set_why(why_out, why_max, "pivot_root into tmpfs failed"); close(proc_self); return e;
    }
    if (mount("/new", "/new", NULL, MS_BIND, NULL) < 0) {
        e = jneg(); set_why(why_out, why_max, "bind-mount /new failed"); close(proc_self); return e;
    }
    if (flags & LX_JAIL_PLANT_KEEP_MOUNT) {
        // Test-only fault: bind-mount /old/proc/version onto /new/leaked so both mountinfo
        // verification and Landlock blocking can be proved on any Linux distro.
        int lfd = open("/new/leaked", O_WRONLY | O_CREAT | O_CLOEXEC, 0600);
        if (lfd >= 0) {
            close(lfd);
            (void)mount("/old/proc/version", "/new/leaked", NULL, MS_BIND, NULL);
        }
    }
    if (umount2("/old", MNT_DETACH) < 0) {
        e = jneg(); set_why(why_out, why_max, "umount2 /old failed"); close(proc_self); return e;
    }
    if (mount(NULL, "/new", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) < 0) {
        e = jneg(); set_why(why_out, why_max, "remount /new ro,nosuid,nodev,noexec failed"); close(proc_self); return e;
    }
    if (chdir("/new") < 0 || syscall(SYS_pivot_root, ".", ".") < 0 || umount2(".", MNT_DETACH) < 0 || chdir("/") < 0) {
        e = jneg(); set_why(why_out, why_max, "final pivot_root into empty root failed"); close(proc_self); return e;
    }

    // Open mountinfo & status AFTER pivot_root so mountinfo captures the new mount namespace,
    // then immediately close proc_self so no /proc directory fd remains.
    int mi_fd = openat(proc_self, "mountinfo", O_RDONLY | O_CLOEXEC);
    int st_fd = openat(proc_self, "status", O_RDONLY | O_CLOEXEC);
    close(proc_self);
    if (mi_fd < 0 || st_fd < 0) {
        e = jneg();
        if (mi_fd >= 0) close(mi_fd);
        if (st_fd >= 0) close(st_fd);
        set_why(why_out, why_max, "openat mountinfo/status after pivot_root failed");
        return e;
    }

    if ((e = drop_caps_j(cap_last, (flags & LX_JAIL_PLANT_KEEP_CAPBND) != 0)) < 0) {
        close(mi_fd); close(st_fd);
        set_why(why_out, why_max, "dropping capabilities or setting no_new_privs failed");
        return e;
    }

    int landlock_ok = 0;
    if (!(flags & LX_JAIL_PLANT_NO_LANDLOCK)) {
        if ((e = apply_landlock()) < 0) {
            close(mi_fd); close(st_fd);
            set_why(why_out, why_max, "Landlock ruleset failed (requires Linux 5.13+ with Landlock enabled)");
            return e;
        }
        landlock_ok = 1;
    }

    int dumpable = prctl(PR_GET_DUMPABLE, 0, 0, 0, 0);
    int nnp = prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0);

    if (!(flags & LX_JAIL_PLANT_NO_SECCOMP)) {
        if ((e = apply_seccomp(my_pid)) < 0) {
            close(mi_fd); close(st_fd);
            set_why(why_out, why_max, "installing seccomp-BPF filter failed");
            return e;
        }
    }

    // Read live status (now showing Seccomp: 2) and mountinfo via pread64, then close both fds.
    ssize_t st_len = pread_all(st_fd, status_out, status_max);
    ssize_t mi_len = pread_all(mi_fd, mountinfo_out, mountinfo_max);
    close(st_fd);
    close(mi_fd);
    if (st_len < 0 || mi_len < 0) {
        set_why(why_out, why_max, "pread status/mountinfo after seccomp failed");
        return st_len < 0 ? (int32_t)st_len : (int32_t)mi_len;
    }

    meta_out[0] = (int32_t)st_len;
    meta_out[1] = (int32_t)mi_len;
    meta_out[2] = dumpable;
    meta_out[3] = nnp;
    meta_out[4] = landlock_ok;
    return 0;
}

// ---- Test probe: runs `lx_jail_egress` in a forked child and exercises one operation inside it.
// op 0: verify + getifaddrs + AF_INET socket; parent also checks /proc/<child>/{status,mountinfo,mem,environ}.
// op 1: execve("/bin/true") -> must die with SIGSYS.
// op 2: socket(AF_UNIX, SOCK_STREAM, 0) -> must die with SIGSYS.
// op 3: fork() -> must die with SIGSYS.
// op 4: kill(parent_pid, 0) -> must die with SIGSYS.
// op 5: open(host_path, O_RDONLY) -> must die with SIGSYS (seccomp).
// op 6: open(host_path, O_RDONLY) with caller's flags (e.g. NO_SECCOMP) -> returns -errno in child.
// op 7: open("/etc/passwd", O_RDONLY) with caller's flags (e.g. NO_SECCOMP|KEEP_MOUNT) -> returns -errno (EACCES from Landlock).
//
// `result_out` gets [wait_kind (0=exited, 1=signaled), code_or_sig, jail_rc, op_rc,
//                    ext_mem_blocked, ext_env_blocked, dumpable, nnp, landlock_ok, status_len, mountinfo_len].
int32_t lx_jail_probe(uint32_t flags, uint32_t op,
                      const uint8_t *host_path_b, size_t host_path_n,
                      uint8_t *status_out, size_t status_max,
                      uint8_t *mountinfo_out, size_t mountinfo_max,
                      int32_t *result_out, size_t result_n) {
    if (result_out == NULL || result_n < 11) return -EINVAL;
    for (size_t i = 0; i < 11; i++) result_out[i] = 0;
    const char *host_path = (host_path_b != NULL && host_path_n > 0 && host_path_b[host_path_n - 1] == 0)
                                ? (const char *)host_path_b : "/etc/passwd";

    int to_parent[2], to_child[2];
    if (pipe2(to_parent, O_CLOEXEC) < 0) return jneg();
    if (pipe2(to_child, O_CLOEXEC) < 0) {
        int e = jneg();
        close(to_parent[0]); close(to_parent[1]);
        return e;
    }

    pid_t parent_pid = getpid();
    pid_t c = fork();
    if (c < 0) {
        int e = jneg();
        close(to_parent[0]); close(to_parent[1]);
        close(to_child[0]); close(to_child[1]);
        return e;
    }
    if (c == 0) {
        close(to_parent[0]);
        close(to_child[1]);
        if (flags & LX_JAIL_PROBE_UNSHARE_UR) {
            uid_t outer_uid = geteuid();
            gid_t outer_gid = getegid();
            if (unshare(CLONE_NEWUSER) < 0) _exit(10);
            int se = write_file_j("/proc/self/setgroups", "deny", 4);
            if (se < 0 && se != -ENOENT) _exit(11);
            char umap[64], gmap[64];
            size_t un = 0, gn = 0;
            umap[un++] = '0'; umap[un++] = ' '; un += put_u_j(umap + un, outer_uid); memcpy(umap + un, " 1\n", 3); un += 3;
            gmap[gn++] = '0'; gmap[gn++] = ' '; gn += put_u_j(gmap + gn, outer_gid); memcpy(gmap + gn, " 1\n", 3); gn += 3;
            if (write_file_j("/proc/self/uid_map", umap, un) < 0) _exit(12);
            if (write_file_j("/proc/self/gid_map", gmap, gn) < 0) _exit(13);
            flags &= ~LX_JAIL_PROBE_UNSHARE_UR;
        }
        uint8_t st_buf[4096], mi_buf[4096], why_buf[256];
        int32_t meta[5] = {0, 0, 0, 0, 0};
        int32_t jrc = lx_jail_egress(flags, st_buf, sizeof st_buf, mi_buf, sizeof mi_buf, why_buf, sizeof why_buf, meta, 5);
        int32_t op_rc = 0;
        if (jrc == 0) {
            if (op == 0) {
                uint8_t v6[17 * 64];
                int32_t n6 = lx_host_ipv6(v6, sizeof v6);
                int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
                if (s >= 0) close(s);
                op_rc = (n6 >= 0 && s >= 0) ? 0 : (n6 < 0 ? n6 : -EIO);
            } else if (op == 1) {
                char *argv[] = {"/bin/true", NULL};
                char *envp[] = {NULL};
                execve("/bin/true", argv, envp);
                op_rc = jneg();
            } else if (op == 2) {
                int s = socket(AF_UNIX, SOCK_STREAM, 0);
                if (s >= 0) { close(s); op_rc = 0; } else { op_rc = jneg(); }
            } else if (op == 3) {
                pid_t f = fork();
                if (f == 0) _exit(0);
                if (f > 0) { int dummy; waitpid(f, &dummy, 0); op_rc = 0; } else { op_rc = jneg(); }
            } else if (op == 4) {
                op_rc = kill(parent_pid, 0) == 0 ? 0 : jneg();
            } else if (op == 5 || op == 6) {
                int fd = open(host_path, O_RDONLY);
                if (fd >= 0) { close(fd); op_rc = 0; } else { op_rc = jneg(); }
            } else if (op == 7) {
                int fd = open("/leaked", O_RDONLY);
                if (fd >= 0) { close(fd); op_rc = 0; } else { op_rc = jneg(); }
            }
        }
        int32_t hdr[7] = { jrc, op_rc, meta[2], meta[3], meta[4], meta[0], meta[1] };
        ssize_t unused = write(to_parent[1], hdr, sizeof hdr);
        (void)unused;
        if (meta[0] > 0) { unused = write(to_parent[1], st_buf, (size_t)meta[0]); (void)unused; }
        if (meta[1] > 0) { unused = write(to_parent[1], mi_buf, (size_t)meta[1]); (void)unused; }
        close(to_parent[1]);
        // Wait for parent to inspect /proc/<child>/* before exiting.
        char go = 0;
        unused = read(to_child[0], &go, 1);
        (void)unused;
        close(to_child[0]);
        _exit(jrc == 0 ? 0 : 2);
    }

    close(to_parent[1]);
    close(to_child[0]);

    int32_t hdr[7] = {0, 0, 0, 0, 0, 0, 0};
    size_t got = 0;
    while (got < sizeof hdr) {
        ssize_t r = read(to_parent[0], (uint8_t *)hdr + got, sizeof hdr - got);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        got += (size_t)r;
    }
    if (got == sizeof hdr) {
        result_out[2] = hdr[0]; // jail_rc
        result_out[3] = hdr[1]; // op_rc
        result_out[6] = hdr[2]; // dumpable
        result_out[7] = hdr[3]; // nnp
        result_out[8] = hdr[4]; // landlock_ok
        int32_t st_len = hdr[5];
        int32_t mi_len = hdr[6];
        int32_t st_saved = 0, mi_saved = 0;
        for (int32_t i = 0; i < st_len;) {
            uint8_t tmp[512];
            size_t want = (size_t)(st_len - i);
            if (want > sizeof tmp) want = sizeof tmp;
            ssize_t r = read(to_parent[0], tmp, want);
            if (r < 0 && errno == EINTR) continue;
            if (r <= 0) break;
            if (status_out != NULL && (size_t)st_saved < status_max) {
                size_t cp = (size_t)r;
                if ((size_t)st_saved + cp > status_max) cp = status_max - (size_t)st_saved;
                memcpy(status_out + st_saved, tmp, cp);
                st_saved += (int32_t)cp;
            }
            i += (int32_t)r;
        }
        for (int32_t i = 0; i < mi_len;) {
            uint8_t tmp[512];
            size_t want = (size_t)(mi_len - i);
            if (want > sizeof tmp) want = sizeof tmp;
            ssize_t r = read(to_parent[0], tmp, want);
            if (r < 0 && errno == EINTR) continue;
            if (r <= 0) break;
            if (mountinfo_out != NULL && (size_t)mi_saved < mountinfo_max) {
                size_t cp = (size_t)r;
                if ((size_t)mi_saved + cp > mountinfo_max) cp = mountinfo_max - (size_t)mi_saved;
                memcpy(mountinfo_out + mi_saved, tmp, cp);
                mi_saved += (int32_t)cp;
            }
            i += (int32_t)r;
        }
        result_out[9] = st_saved;
        result_out[10] = mi_saved;

        // Child is now paused on `to_child`: inspect /proc/<child>/mem and /proc/<child>/environ.
        result_out[4] = lx_mem_unreadable((int64_t)c);
        char epath[64];
        memcpy(epath, "/proc/", 6);
        size_t ek = 6 + put_u_j(epath + 6, (unsigned long)c);
        memcpy(epath + ek, "/environ", 9);
        int efd = open(epath, O_RDONLY | O_CLOEXEC);
        if (efd >= 0) {
            close(efd);
            result_out[5] = 0;
        } else {
            result_out[5] = (errno == EACCES || errno == EPERM) ? 1 : jneg();
        }
    }
    close(to_parent[0]);
    close(to_child[1]);

    int wst = 0;
    while (waitpid(c, &wst, 0) < 0 && errno == EINTR) {}
    if (WIFEXITED(wst)) {
        result_out[0] = 0;
        result_out[1] = WEXITSTATUS(wst);
    } else if (WIFSIGNALED(wst)) {
        result_out[0] = 1;
        result_out[1] = WTERMSIG(wst);
    } else {
        result_out[0] = 2;
        result_out[1] = wst;
    }
    return 0;
}
