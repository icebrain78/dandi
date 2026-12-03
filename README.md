# Dandi (단디)

**Milestone-verified receivables STO on Solana for Busan shipbuilding & export suppliers.**

> "단디" is Busan dialect for *"do it right, make it sure."*
> Dandi only mints receivable notes for what has been **proven** — a classification-society inspection or a shipped Bill of Lading, signed on-chain by a designated verifier. We call it **Proof of Weld**.

Built for **Busan Blockchain Hackathon 2026 — Busan RWA track**.

## Live demo
**https://dandi-jade-two.vercel.app** — no wallet needed: the page creates six role wallets, funds them with devnet SOL + demo USDC, and walks through the whole lifecycle with one-click attack attempts.

## Deployed (Solana devnet)
- Program: [`GGpMRb4JyoQCPNZ8Qnt3xj2ckNPnu4LdeMnRu6xzBN9L`](https://explorer.solana.com/address/GGpMRb4JyoQCPNZ8Qnt3xj2ckNPnu4LdeMnRu6xzBN9L?cluster=devnet)

## How it works
| Step | Who | On-chain rule |
|---|---|---|
| `create_po` | Supplier | Milestones must sum to 100%. Note mint must be Token-2022 with **DefaultAccountState = Frozen**, mint authority = PO PDA, freeze authority = issuer (securities firm). |
| `attest_milestone` | Designated verifier only | Stores SHA-256 of the evidence document; opens that milestone's share of face value. |
| `subscribe` | KYC'd investor | Issuance ≤ face × attested %. Investor's note account must be thawed (KYC) by the issuer. Pays discounted USDC straight to the supplier. |
| `repay` | Buyer (shipyard) | USDC into a PO-owned vault, never above face value. |
| `redeem` | Note holder | Burn notes, receive USDC 1:1 from the vault. |

Because accounts are frozen by default, notes can never move to a wallet the issuer has not KYC'd.

## Tests
`tests/dandi.test.ts` runs the whole lifecycle including the attacks: issuing before any proof, forged attestations by non-verifiers, double attestation, non-KYC subscription, exceeding the attested cap, transferring notes out of the KYC perimeter, redeeming before repayment, over-repayment.

```bash
anchor build                      # Anchor 1.2.2
./run-local-test.sh               # local validator on :18899
ANCHOR_PROVIDER_URL=https://api.devnet.solana.com ANCHOR_WALLET=<funded keypair> npx tsx --test tests/*.test.ts
```

Status: local ✅ · devnet ✅

## License
MIT
