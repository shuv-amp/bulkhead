#!/usr/bin/env bash
# The on-chain programs: build Floor, Vault, Harbor and Quay for sBPF v3 (and check
# each binary passes the SIMD-0500 gate), then run them in LiteSVM, i.e. the
# real agave runtime and loader-v3 with the mainnet feature set: every Floor
# and Vault scenario, the negative tests, compute measurements, and the
# program-vs-model differential.
#   scripts/check-programs.sh         # build + LiteSVM tests
#   E2E=1 scripts/check-programs.sh   # also, on local validators: the attacker-vs-guardian
#                                     # run, the Quay run (both venues, every playbook,
#                                     # the demo service), and rehearsals of the devnet deploy
#                                     # and of taking Quay to devnet
# Requires the Agave CLI v4.3.0 (cargo-build-sbf, solana-test-validator) and,
# for E2E, Node 20+. The tests use the toolchain in programs/tests/rust-toolchain.toml.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
scripts/build-programs.sh
echo "== LiteSVM program tests"
(cd programs/tests && cargo test --locked --release)
# After the tests, so a lint never hides a test result.
echo "== clippy (the LiteSVM harness: its own workspace)"
(cd programs/tests && cargo clippy --locked --release --tests -- -D warnings)
if [ "${E2E:-0}" = 1 ]; then
  echo "== end to end (solana-test-validator, Cloud guardian, attacker)"
  cloud/e2e/run.sh
  echo "== Quay end to end (the plain and the Bulkhead venue, every playbook, the guardian, the demo service)"
  cloud/e2e/quay.sh
  echo "== deploy rehearsal (fresh validator, real loader deploys, market setup, early seal refused)"
  scripts/deploy-dryrun.sh
  echo "== Quay's devnet rehearsal (from devnet's state: the placeholder replaced, both venues, every step twice)"
  scripts/quay-dryrun.sh
fi
echo "PROGRAM CHECKS PASSED"
