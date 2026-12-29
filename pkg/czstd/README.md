# czstd

zstd 1.5.7 for captures, from C: the release tarball (SHA-256
`eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3`), `lib/common`, `lib/compress`
and `lib/decompress` in `vendor/zstd`, built with the package as C sources, so it links into the
static guest (`x86_64-linux-musl`) and the host alike with no shared library. Assembly and the
legacy formats are left out (`ZSTD_DISABLE_ASM`, `ZSTD_LEGACY_SUPPORT=0`).

`src/czstd.c` is the whole binding: one frame per object, level 3, its content size declared, no
dictionary and no checksum (the object's key is its SHA-256). A frame from anyone else is checked to
be exactly one plain frame of exactly the bytes given, and is decompressed only into a buffer of
the size it declares, so it takes no more memory than its caller allowed for. Each thread keeps one
compression and one decompression context; `Sys` is `shareable`, and the capture compresses on
every core.

SHA-256 is Blood's `std.crypto.sha256`. Measured on a Ryzen 9 9950X3D in a release build, over 64
MiB: SHA-256 2,661 MB/s (it uses the SHA extensions, so C would not be faster), Blood's own zstd
221 MB/s to compress and 1,216 MB/s to decompress. This zstd is used for both.

Updating: replace `vendor/zstd` with the same three directories of a newer release, checked
against its published SHA-256, and update the hash above.
