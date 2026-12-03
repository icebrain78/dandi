#!/bin/bash
# Local E2E: start a test validator on 18899 with the program preloaded, run tests, stop it.
# (Ports 8000/8899 are taken by other services on our dev server, so we use the 18xxx range.)
source /mnt/external/work/dandi-toolchain/env.sh 2>/dev/null || true
cd "$(dirname "$0")"
rm -rf test-ledger
solana-test-validator --quiet --reset --ledger test-ledger --rpc-port 18899 --faucet-port 19900 --gossip-port 18000 --dynamic-port-range 18001-18040 \
  --bpf-program GGpMRb4JyoQCPNZ8Qnt3xj2ckNPnu4LdeMnRu6xzBN9L target/deploy/dandi.so > validator.log 2>&1 &
VPID=$!
for i in $(seq 1 60); do solana -u http://127.0.0.1:18899 cluster-version >/dev/null 2>&1 && break; sleep 1; done
ANCHOR_PROVIDER_URL=http://127.0.0.1:18899 ANCHOR_WALLET=$HOME/.config/solana/id.json npx tsx --test tests/*.test.ts
RC=$?
kill $VPID; wait $VPID 2>/dev/null
exit $RC
