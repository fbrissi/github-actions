#!/usr/bin/env bash
# Installs the pinned, SHA-256 verified rtk (Apache-2.0 edition) and registers its command-rewrite hook for the harness.
# A checksum mismatch fails the step; any other problem only warns, and the harness runs without rtk.
set -euo pipefail

: "${AI_HARNESS:?AI_HARNESS is required}"
: "${RTK_VERSION:?RTK_VERSION is required}"
: "${RTK_DIR:?RTK_DIR is required}"

skip() {
  echo "::warning::rtk is not installed, the harness runs without it: $1"
  echo 'enabled=false' >> "$GITHUB_OUTPUT"
  exit 0
}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64 | Linux-amd64)
    target=x86_64-unknown-linux-musl
    sha256="${RTK_SHA256_X86_64:?RTK_SHA256_X86_64 is required}"
    ;;
  Linux-aarch64 | Linux-arm64)
    target=aarch64-unknown-linux-musl
    sha256="${RTK_SHA256_AARCH64:?RTK_SHA256_AARCH64 is required}"
    ;;
  *) skip "no pinned rtk build for $(uname -s)-$(uname -m)." ;;
esac

mkdir -p "$RTK_DIR/bin"
archive="$RTK_DIR/rtk-oss-${target}.tar.gz"
curl -fsSL --retry 3 --output "$archive" \
  "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/rtk-oss-${target}.tar.gz" ||
  skip "downloading rtk ${RTK_VERSION} failed."
actual="$(sha256sum "$archive" | cut -d ' ' -f 1)"
if [ "$actual" != "$sha256" ]; then
  rm -f "$archive"
  echo "::error::The rtk ${RTK_VERSION} archive does not match its pinned SHA-256."
  exit 1
fi
tar -xzf "$archive" -C "$RTK_DIR/bin" rtk || skip 'extracting rtk failed.'
rm -f "$archive"
chmod 0755 "$RTK_DIR/bin/rtk"

# Telemetry is opt-in and stays off; the history and recall databases live in RTK_DIR, removed after the run.
export PATH="$RTK_DIR/bin:$PATH" RTK_TELEMETRY_DISABLED=1 RTK_DB_PATH="$RTK_DIR/history.db" RTK_RECALL_DB="$RTK_DIR/recall.db"
rtk --version || skip 'the rtk binary does not run on this runner.'

# --auto-patch registers the hook without prompting; --no-trust-filters keeps filters from the checkout disabled.
# Without a terminal no other prompt (telemetry, proxy) is answered, so both stay off.
init=(rtk init --global --auto-patch --no-trust-filters)
if [ "$AI_HARNESS" = 'opencode' ]; then
  init+=(--opencode)
fi
"${init[@]}" </dev/null || skip "'${init[*]}' failed."

echo "$RTK_DIR/bin" >> "$GITHUB_PATH"
echo 'enabled=true' >> "$GITHUB_OUTPUT"
