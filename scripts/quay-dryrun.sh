#!/usr/bin/env bash
# Rehearse taking Quay to devnet (cloud/deploy/quay.mjs) on a fresh local
# validator, from the state devnet is in before it: the Vault at the devnet
# Vault's id, Harbor's binary as a placeholder at Quay's id with 100,000 bytes
# of programdata, and `market.mjs setup` run against it (protocol registered,
# vault with calibrated caps, the whale's 10,000,000 test USDC deposited, the
# seal proposed). Then every step of quay.mjs twice, the second time to show
# it resumes and skips (and spends nothing), the guardians' heartbeat, and
# what can be shown before a seal: a deposit lands, a withdrawal is refused
# with the Vault's NotSealed, the placeholder's instructions are gone.
#
#   scripts/quay-dryrun.sh
#
# Ports: the validator's RPC on 8899 (the default), its websocket on 8900,
# gossip on 8902, its other ports in [8903, 8931), its faucet on 9900. It
# leaves alone anything it did not start: it stops only its own validator, by
# its pid. Its directory is target/quay-dryrun (BULKHEAD_QUAY_DRYRUN_DIR).
# The binaries are target/deploy's, which scripts/build-programs.sh builds for
# the devnet Vault: Harbor's is the placeholder's exact bytes on devnet.
# Nothing leaves this machine. Requires the Agave CLI and Node 20+.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
D="${BULKHEAD_QUAY_DRYRUN_DIR:-target/quay-dryrun}"
PORT=8899
RPC="http://127.0.0.1:$PORT"
DEVNET_VAULT=HK5FbaLtvNSPHj9HYbuStfVxXktkoMejJ9GEjn8WCY1b
QUAY_SO=target/deploy/bulkhead_quay.so
HARBOR_SO=target/deploy/bulkhead_harbor.so
for f in target/deploy/bulkhead_vault.so "$HARBOR_SO" "$QUAY_SO"; do
  [ -f "$f" ] || { echo "no $f: run scripts/build-programs.sh first" >&2; exit 1; }
done
rm -rf "$D"
mkdir -p "$D"
fail() { echo "QUAY DRY RUN FAILED: $*"; exit 1; }

solana-keygen new --no-bip39-passphrase --silent --force --outfile "$D/deployer.json"
solana-keygen new --no-bip39-passphrase --silent --force --outfile "$D/quay-program.json"
DEPLOYER=$(solana-keygen pubkey "$D/deployer.json")
QUAY=$(solana-keygen pubkey "$D/quay-program.json")

echo "== a fresh solana-test-validator on :$PORT, the Vault at the devnet Vault's id"
solana-test-validator --reset --quiet --ledger "$D/ledger" --rpc-port "$PORT" --faucet-port 9900 \
  --gossip-port 8902 --dynamic-port-range 8903-8931 \
  --upgradeable-program "$DEVNET_VAULT" target/deploy/bulkhead_vault.so "$DEPLOYER" > "$D/validator.log" 2>&1 &
VPID=$!
trap 'kill $VPID 2>/dev/null || true' EXIT
healthy=0
for _ in $(seq 1 120); do
  curl -s "$RPC" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"' && { healthy=1; break; }
  kill -0 $VPID 2>/dev/null || { tail -5 "$D/validator.log"; fail "the validator exited"; }
  sleep 0.5
done
[ "$healthy" = 1 ] || fail "the validator did not become healthy"
solana airdrop 500 "$DEPLOYER" --url "$RPC" > /dev/null

echo "== the placeholder: Harbor's binary at Quay's id, 100,000 bytes of programdata (as on devnet)"
solana program deploy --url "$RPC" --keypair "$D/deployer.json" --upgrade-authority "$D/deployer.json" \
  --program-id "$D/quay-program.json" --max-len 100000 "$HARBOR_SO" > "$D/placeholder.log" 2>&1
# (The CLI's output, which can hold a throwaway buffer's recovery phrase, stays in the log.)
echo "   $QUAY runs $HARBOR_SO ($(shasum -a 256 "$HARBOR_SO" | cut -c1-16)…)"

echo "== market.mjs setup through the placeholder (as on devnet)"
node cloud/deploy/market.mjs setup "$RPC" "$D/market" "$D/deployer.json" "$DEVNET_VAULT" "$QUAY" > "$D/setup.log"
tail -3 "$D/setup.log"

Q=(node cloud/deploy/quay.mjs)
ARGS=("$RPC" "$D/market" "$D/deployer.json" "$QUAY_SO")
lamports() { solana balance "$DEPLOYER" --url "$RPC" --lamports | cut -d' ' -f1; }

echo "== quay.mjs plan"
"${Q[@]}" plan "${ARGS[@]}"

echo "== quay.mjs upgrade, refusing a binary that is not Quay (the placeholder's own)"
if "${Q[@]}" upgrade "$RPC" "$D/market" "$D/deployer.json" "$HARBOR_SO" > "$D/upgrade-wrong.log" 2>&1; then
  cat "$D/upgrade-wrong.log"; fail "upgrade accepted Harbor's binary"
fi
grep -E "refusing|blocked" "$D/upgrade-wrong.log" | head -2

echo "== quay.mjs upgrade: the checks, then the command it prints"
set +e
"${Q[@]}" upgrade "${ARGS[@]}" | tee "$D/upgrade-1.log"
code=${PIPESTATUS[0]}
set -e
[ "$code" = 3 ] || fail "upgrade exited $code, expected 3 (the command to run)"
cmd=$(grep '^solana program deploy ' "$D/upgrade-1.log")
echo "== running it"
bash -c "$cmd" > "$D/upgrade-cli.log" 2>&1 || { grep -v -i "seed phrase\|recover" "$D/upgrade-cli.log" | tail -5; fail "the upgrade command failed"; }
grep -E "^(Program Id|Signature)" "$D/upgrade-cli.log"
for i in 1 2; do
  echo "== quay.mjs upgrade ($i of 2): the bytes on chain"
  "${Q[@]}" upgrade "${ARGS[@]}" | tail -1
done

# Each step twice: the second run must find everything on chain and send nothing.
for step in init markets twin configs check; do
  echo "== quay.mjs $step (1 of 2)"
  "${Q[@]}" "$step" "${ARGS[@]}"
  before=$(lamports)
  echo "== quay.mjs $step (2 of 2): resumes, skips"
  "${Q[@]}" "$step" "${ARGS[@]}" > "$D/$step-2.log"
  grep -E "^(done|to do|BLOCKED)|QUAY CHECK|wrote|refusing" "$D/$step-2.log" || true
  after=$(lamports)
  [ "$before" = "$after" ] || fail "the second $step spent $((before - after)) lamports: it did not skip"
  echo "   the second $step sent nothing"
done

echo "== the guardians' heartbeat (market.mjs heartbeat) works for this directory"
node cloud/deploy/market.mjs heartbeat "$RPC" "$D/market" "$D/deployer.json"

echo "== before the seal: a deposit lands, a withdrawal is refused with NotSealed"
"${Q[@]}" rehearse-preseal "${ARGS[@]}"

echo "== check, after all of it"
"${Q[@]}" check "${ARGS[@]}" | tail -1
echo "QUAY DRY RUN PASSED"
