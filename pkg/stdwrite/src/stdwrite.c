// A write that says how much it wrote, and a wait for room: what writing all of a buffer to a
// descriptor that may be non-blocking needs, without losing or repeating a byte.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <unistd.h>

// Writes up to `n` bytes of `buf` to `fd`: how many it wrote, or -errno (-EAGAIN when there is no
// room on a non-blocking descriptor, having written nothing).
int64_t sw_write(int32_t fd, const uint8_t *buf, size_t n) {
    ssize_t r;
    do { r = write(fd, buf, n); } while (r < 0 && errno == EINTR);
    return r < 0 ? -(int64_t)errno : (int64_t)r;
}

// Waits at most `ms` for room to write on `fd`: 1 when there is, 0 when the time ran out, -errno.
int32_t sw_wait_writable(int32_t fd, int32_t ms) {
    struct pollfd p = {.fd = fd, .events = POLLOUT, .revents = 0};
    int r;
    do { r = poll(&p, 1, ms); } while (r < 0 && errno == EINTR);
    return r < 0 ? -errno : r;
}

// For tests: a pipe whose write end is non-blocking. out: [read end, write end].
int32_t sw_test_pipe(int32_t *out, size_t n) {
    if (n < 2) return -EINVAL;
    int fds[2];
    if (pipe(fds) < 0) return -errno;
    int fl = fcntl(fds[1], F_GETFL);
    if (fl < 0 || fcntl(fds[1], F_SETFL, fl | O_NONBLOCK) < 0) { int e = errno; close(fds[0]); close(fds[1]); return -e; }
    out[0] = fds[0];
    out[1] = fds[1];
    return 0;
}

// For tests: reads up to `n` bytes from `fd`, blocking: how many, 0 at the end, or -errno.
int64_t sw_test_read(int32_t fd, uint8_t *buf, size_t n) {
    ssize_t r;
    do { r = read(fd, buf, n); } while (r < 0 && errno == EINTR);
    return r < 0 ? -(int64_t)errno : (int64_t)r;
}

int32_t sw_test_close(int32_t fd) { return close(fd) < 0 ? -errno : 0; }
