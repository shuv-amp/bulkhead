#!/usr/bin/env bash
# Build Quay bound to one Vault program id, exactly as scripts/build-harbor.sh
# builds Harbor (the same build.rs bakes the id in).
#
#   scripts/build-quay.sh [vault-pubkey] [out-dir]
#
# The default pubkey is the devnet Vault and the default directory is
# `target/deploy`, which is what the LiteSVM tests load. A leftover
# BULKHEAD_VAULT_ID is not that default: pass the pubkey as the first
# argument. A local deploy passes its own Vault and a separate directory, so
# it does not replace the binary the tests run with one that signs for
# another Vault.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
VAULT_ID="${1:-HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b}"
OUT="${2:-target/deploy}"
export BULKHEAD_VAULT_ID="$VAULT_ID"
TOOLS_VERSION="${PLATFORM_TOOLS_VERSION:-v1.57}"
TOOLS="${PLATFORM_TOOLS:-$HOME/.cache/solana/$TOOLS_VERSION/platform-tools}"
if [ ! -x "$TOOLS/rust/bin/rustc" ]; then
  echo "platform-tools rustc not found at $TOOLS; run scripts/build-programs.sh once" >&2
  exit 1
fi
echo "== Quay for Vault $VAULT_ID"
RUSTC="$TOOLS/rust/bin/rustc" cargo-build-sbf --no-rustup-override --tools-version "$TOOLS_VERSION" --arch v3 \
  --manifest-path programs/quay/Cargo.toml --sbf-out-dir "$OUT" -- --locked
