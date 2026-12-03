#!/usr/bin/env bash
# Quay end to end on local validators: the Vault and Quay twice (the Bulkhead
# venue and its plain twin), a sealed market, the price keeper, the Cloud
# guardian and the demo service, every playbook on both venues
# (cloud/e2e/quay.mjs says what each scenario checks).
#
#   cloud/e2e/quay.sh                    # every scenario
#   cloud/e2e/quay.sh oracle-watch       # one or more by name
#
# Quay is built for the locally built Vault's id into the run's own directory
# (scripts/build-quay.sh), so target/deploy keeps the binary the LiteSVM
# tests load. The world is built on LiteSVM with a back-dated clock and loaded
# into each validator, as cloud/e2e/run.sh does: a real validator cannot skip
# the 72h seal. The trace goes to target/e2e/quay-trace.json.
# Requires: the Agave CLI (solana-test-validator), Node >= 20, scripts/build-programs.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
BASE="${BULKHEAD_E2E_DIR:-target/e2e}"
case "$BASE" in
  /*) ;;
  *) BASE="$(pwd)/$BASE" ;;
esac
E="$BASE/quay"
mkdir -p "$E/bin"
VAULT=$(solana-keygen pubkey target/deploy/bulkhead_vault-keypair.json)

scripts/build-quay.sh "$VAULT" "$E/bin"
echo "== building the world (LiteSVM, the same program ids, a back-dated clock)"
(cd programs/tests && BULKHEAD_E2E_DIR="$E" BULKHEAD_VAULT_ID="$VAULT" QUAY_SO="$E/bin/bulkhead_quay.so" \
  cargo test --locked --release --test quay_world -- --ignored > "$E/world-build.log" 2>&1) \
  || { tail -30 "$E/world-build.log"; echo "the Quay world did not build"; exit 1; }
# Keypair.load refuses a key file others can read; the world writes them 0644.
chmod 700 "$E/keys" && chmod 600 "$E"/keys/*.json
QUAY_TRACE="$BASE/quay-trace.json" node cloud/e2e/quay.mjs "$E" "$@"
