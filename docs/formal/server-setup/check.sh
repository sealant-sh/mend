#!/usr/bin/env bash
# Model-checks ServerSetup.tla with tlx or TLC (README.md beside this file says what it checks).
#
#   check.sh                every row of ROWS at the full bounds; exits 0 only when each row ends
#                           with the verdict and the distinct-state count ROWS pins
#   check.sh --quick        smaller bounds (1 preview, 1 crash): fast, for pull requests
#   check.sh <row>          one row, printing the checker's whole output and its trace
#   check.sh --engine tlc   any of the above with TLC instead of tlx (MEND_FORMAL_ENGINE=tlc too)
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)

TLA2TOOLS_VERSION=1.7.4
TLA2TOOLS_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

# row | mutants | invariants | expected outcome | distinct states | at --quick
ROWS=(
  "code|{}|NoPublicOpenRegistration NoUnverifiedTlsClaim CrashRecoveryIdempotency PreviewTlsGated ExplicitPortExposure|holds|392|220"
  "mutant-open-before-account|{\"open-before-account\"}|NoPublicOpenRegistration|violated NoPublicOpenRegistration|34|34"
  "mutant-claim-live-unverified|{\"claim-live-unverified\"}|NoUnverifiedTlsClaim|violated NoUnverifiedTlsClaim|113|97"
  "mutant-duplicate-bootstrap-account|{\"duplicate-bootstrap-account\"}|CrashRecoveryIdempotency|violated CrashRecoveryIdempotency|269|195"
  "mutant-skip-tls-ask|{\"skip-tls-ask\"}|PreviewTlsGated|violated PreviewTlsGated|114|98"
  "mutant-expose-ssh-unasked|{\"expose-ssh-unasked\"}|ExplicitPortExposure|violated ExplicitPortExposure|81|73"
)

usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; }

previews="{p1, p2}"
max_crashes=2
quick=0
only=""
engine=${MEND_FORMAL_ENGINE:-tlx}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --quick) quick=1 ;;
    --engine)
      [[ $# -ge 2 ]] || { echo "check.sh: --engine needs tlc or tlx" >&2; exit 2; }
      engine=$2
      shift
      ;;
    --engine=*) engine=${1#--engine=} ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "check.sh: unknown option $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      [[ -z "$only" ]] || { echo "check.sh: one row at a time ($only, $1)" >&2; exit 2; }
      only=$1
      ;;
  esac
  shift
done
if [[ $quick -eq 1 ]]; then
  previews="{p1}"
  max_crashes=1
fi
case "$engine" in
  tlc | tlx) ;;
  *)
    echo "check.sh: unknown engine $engine; it is tlc or tlx" >&2
    exit 2
    ;;
esac

scratch=$(mktemp -d -t server-setup.XXXXXX)
trap 'rm -rf -- "$scratch"' EXIT

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

if [[ "$engine" == tlx ]]; then
  if [[ -n "${MEND_TLX:-}" ]]; then
    tlx=$MEND_TLX
    if [[ ! -x "$tlx" ]]; then
      echo "check.sh: MEND_TLX is $MEND_TLX, which is not an executable; nothing was checked." >&2
      exit 2
    fi
  elif ! tlx=$(bash "$here/../tlx.sh"); then
    echo "check.sh: no tlx, and ../tlx.sh could not build it (above); nothing was checked." >&2
    exit 2
  fi
  version=$("$tlx" check "$scratch/none.tla" 2>&1 | sed -n 's/^tlx version //p' | head -1 || true)
  header="tlx ${version:-(version unknown)} ($tlx)"
  checker=("$tlx" check -tlc)
else
  if [[ -n "${TLA2TOOLS_JAR:-}" ]]; then
    jar=$TLA2TOOLS_JAR
    tlc=(java -XX:+UseParallelGC -cp "$jar" tlc2.TLC)
  elif command -v nix >/dev/null; then
    out=$(nix build --no-link --print-out-paths --inputs-from "$root" nixpkgs#tlaplus \
      2> >(grep -v "Git tree '.*' is dirty" >&2))
    jar="$out/share/java/tla2tools.jar"
    tlc=("$out/bin/tlc")
  else
    cache="${XDG_CACHE_HOME:-$HOME/.cache}/mend-formal"
    jar="$cache/tla2tools-$TLA2TOOLS_VERSION.jar"
    if [[ ! -f "$jar" ]]; then
      mkdir -p "$cache"
      curl -fsSL -o "$jar.part" \
        "https://github.com/tlaplus/tlaplus/releases/download/v$TLA2TOOLS_VERSION/tla2tools.jar"
      mv "$jar.part" "$jar"
    fi
    tlc=(java -XX:+UseParallelGC -cp "$jar" tlc2.TLC)
  fi
  if [[ "$(sha256_of "$jar")" != "$TLA2TOOLS_SHA256" ]]; then
    echo "check.sh: $jar is not tla2tools $TLA2TOOLS_VERSION (sha256 differs); nothing was checked" >&2
    exit 2
  fi
  export JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=$scratch -XX:MaxRAMPercentage=75.0"
  header="TLC (tla2tools $TLA2TOOLS_VERSION)"
  checker=("${tlc[@]}" -difftrace)
fi

progress() {
  if [[ -n "${MEND_FORMAL_PROGRESS:-}" ]]; then
    grep --line-buffered -E '^(Progress|Running|Starting|Finished)' | sed -u "s/^/  $1: /" >&2
  else
    cat >/dev/null
  fi
}

run_row() {
  local name=$1 mutants=$2 invariants=$3 expected=$4 pinned=$5
  local cfg="$scratch/$name.cfg" log="$scratch/$name.out"
  {
    echo "CONSTANTS"
    echo "  Previews = $previews"
    echo "  MaxCrashes = $max_crashes"
    echo "  Mutants = $mutants"
    echo "SPECIFICATION Spec"
    echo "INVARIANT TypeOK"
    for inv in $invariants; do echo "INVARIANT $inv"; done
    echo "SYMMETRY Symmetry"
    echo "CHECK_DEADLOCK FALSE"
  } >"$cfg"
  local workers=${MEND_FORMAL_WORKERS:-auto}
  [[ "$expected" == holds ]] || workers=1
  local started=$SECONDS
  (cd "$here" && "${checker[@]}" -workers "$workers" -config "$cfg" \
    -metadir "$scratch/meta-$name" MCServerSetup.tla) 2>&1 \
    | grep --line-buffered -v '^Picked up JAVA_TOOL_OPTIONS' | tee "$log" | progress "$name" || true
  local seconds=$((SECONDS - started))
  local observed
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    observed="holds"
  elif violated=$(grep -o '^Error: Invariant [A-Za-z]* is violated' "$log" | head -1) && [[ -n "$violated" ]]; then
    observed="violated $(echo "$violated" | cut -d' ' -f3)"
  else
    observed="error"
  fi
  local states
  states=$(grep -o '[0-9,]* distinct states found' "$log" | tail -1 | cut -d' ' -f1 | tr -d ,)
  local verdict="as expected"
  if [[ "$observed" != "$expected" ]]; then
    verdict="NOT AS EXPECTED"
  elif [[ "${states:-?}" != "$pinned" ]]; then
    verdict="NOT AS EXPECTED: ROWS pins $pinned states"
  fi
  printf '%-36s %-36s %-36s %10s %5ss  %s\n' "$name" "expected: $expected" "observed: $observed" \
    "${states:-?}" "$seconds" "$verdict"
  if [[ -n "$only" || "$verdict" != "as expected" ]]; then
    echo "----- $engine output for $name -----"
    cat "$log"
    echo "----- end of $name -----"
  fi
  [[ "$verdict" == "as expected" ]]
}

echo "$header · Previews = $previews · MaxCrashes = $max_crashes · $(git -C "$root" rev-parse --short HEAD)"
failed=0
matched=0
for row in "${ROWS[@]}"; do
  IFS='|' read -r name mutants invariants expected full_states quick_states <<<"$row"
  [[ -n "$only" && "$name" != "$only" ]] && continue
  matched=1
  pinned=$full_states
  [[ $quick -eq 1 ]] && pinned=$quick_states
  run_row "$name" "$mutants" "$invariants" "$expected" "$pinned" || failed=1
done
if [[ $matched -eq 0 ]]; then
  echo "check.sh: no row named $only; rows are:" >&2
  for row in "${ROWS[@]}"; do echo "  ${row%%|*}" >&2; done
  exit 2
fi
exit $failed
