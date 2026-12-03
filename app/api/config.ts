// Public demo configuration (no secrets).
import { issuer, dusdcMint, RPC_URL } from "./_lib.js";

export default function handler(_req: any, res: any) {
  try {
    res.status(200).json({
      rpc: RPC_URL.includes("api-key") ? "https://api.devnet.solana.com" : RPC_URL,
      issuer: issuer().publicKey.toBase58(),
      dusdcMint: dusdcMint().toBase58(),
    });
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
}
