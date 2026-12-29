# Source this before blood test or build on NixOS. It points BLOOD_CC at a small wrapper around
# Clang 19 that adds the OpenSSL 3 headers and libraries pkg/ossl needs (Blood's C build does not
# pass C_INCLUDE_PATH or LIBRARY_PATH through), and sets LD_LIBRARY_PATH for the binaries it
# builds. Ubuntu CI uses libssl-dev and plain clang-18 instead.
export PATH="$HOME/.blood/bin:$PATH"
_clang="$(nix build --no-link --print-out-paths nixpkgs#llvmPackages_19.clang)/bin/clang"
_ossl_dev="$(nix build --no-link --print-out-paths nixpkgs#openssl.dev)"
_ossl_lib="$(nix build --no-link --print-out-paths nixpkgs#openssl.out)/lib"
_cc="${XDG_RUNTIME_DIR:-/tmp}/mend-ossl-cc-$(id -u)"
cat > "$_cc.new" <<EOF
#!/bin/sh
case " \$* " in
  *" -v "*|*" --version "*|*" -c "*|*" -S "*|*" -E "*) exec "$_clang" -I"$_ossl_dev/include" "\$@" ;;
esac
exec "$_clang" -I"$_ossl_dev/include" -L"$_ossl_lib" -Wl,-rpath,"$_ossl_lib" "\$@"
EOF
chmod 0755 "$_cc.new" && mv "$_cc.new" "$_cc"
export BLOOD_CC="$_cc"
export LD_LIBRARY_PATH="$_ossl_lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
unset _clang _ossl_dev _ossl_lib _cc
