// Funds a fresh demo session: a little devnet SOL for each role wallet, and demo
// USDC (dUSDC) for the roles that pay (buyer, investors).
// Guards: max 6 wallets, only brand-new (zero balance) wallets, funder floor, IP rate limit.
import { LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { conn, funder, dusdcMint, rateLimited, clientIp, parsePubkey } from "./_lib.js";

const SOL_EACH = 0.02 * LAMPORTS_PER_SOL;
const DUSDC_EACH = 2_000 * 1_000_000; // 2,000 dUSDC (6 decimals)
const FUNDER_FLOOR = 0.3 * LAMPORTS_PER_SOL;

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (rateLimited(clientIp(req), 5, 60 * 60 * 1000)) {
    return res.status(429).json({ error: "데모 세션을 너무 자주 만들었습니다. 잠시 후 다시 시도해 주세요." });
  }
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const wallets = (body.wallets || []).map(parsePubkey);
    const usdcTo = (body.usdcTo || []).map(parsePubkey);
    if (!wallets.length || wallets.length > 6 || wallets.some((w: any) => !w)) {
      return res.status(400).json({ error: "wallets: 1-6 valid public keys" });
    }
    if (usdcTo.length > 3 || usdcTo.some((w: any) => !w || !wallets.some((x: any) => x.equals(w)))) {
      return res.status(400).json({ error: "usdcTo must be ≤3 of the funded wallets" });
    }
    const f = funder();
    const bal = await conn.getBalance(f.publicKey);
    if (bal < FUNDER_FLOOR + wallets.length * SOL_EACH) {
      return res.status(503).json({ error: "데모 지급 지갑 잔액이 부족합니다. 운영자에게 알려 주세요." });
    }
    const balances = await Promise.all(wallets.map((w: any) => conn.getBalance(w)));
    if (balances.some((b) => b > 0)) {
      return res.status(400).json({ error: "새로 만든 지갑에만 지급합니다." });
    }

    const mint = dusdcMint();
    const tx = new Transaction();
    for (const w of wallets) tx.add(SystemProgram.transfer({ fromPubkey: f.publicKey, toPubkey: w, lamports: SOL_EACH }));
    for (const w of usdcTo) {
      const ata = getAssociatedTokenAddressSync(mint, w, false, TOKEN_PROGRAM_ID);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(f.publicKey, ata, w, mint, TOKEN_PROGRAM_ID));
      tx.add(createMintToInstruction(mint, ata, f.publicKey, DUSDC_EACH, [], TOKEN_PROGRAM_ID));
    }
    const sig = await sendAndConfirmTransaction(conn, tx, [f], { commitment: "confirmed" });
    res.status(200).json({ signature: sig });
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
}
