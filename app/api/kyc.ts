// Issuer (securities firm) KYC approval: thaws an investor's note account.
// Only for note mints whose freeze authority is our demo issuer.
import { Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  createThawAccountInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import { conn, issuer, rateLimited, clientIp, parsePubkey } from "./_lib.js";

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (rateLimited(clientIp(req), 20, 60 * 60 * 1000)) return res.status(429).json({ error: "too many requests" });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const owner = parsePubkey(body.owner);
    const noteMint = parsePubkey(body.noteMint);
    if (!owner || !noteMint) return res.status(400).json({ error: "owner, noteMint required" });

    const iss = issuer();
    const mint = await getMint(conn, noteMint, "confirmed", TOKEN_2022_PROGRAM_ID);
    if (!mint.freezeAuthority?.equals(iss.publicKey)) {
      return res.status(403).json({ error: "이 발행사가 관리하는 채권 토큰이 아닙니다." });
    }
    const ata = getAssociatedTokenAddressSync(noteMint, owner, false, TOKEN_2022_PROGRAM_ID);
    const acc = await getAccount(conn, ata, "confirmed", TOKEN_2022_PROGRAM_ID);
    if (!acc.isFrozen) return res.status(200).json({ alreadyApproved: true });

    const tx = new Transaction().add(createThawAccountInstruction(ata, noteMint, iss.publicKey, [], TOKEN_2022_PROGRAM_ID));
    const sig = await sendAndConfirmTransaction(conn, tx, [iss], { commitment: "confirmed" });
    res.status(200).json({ signature: sig });
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
}
