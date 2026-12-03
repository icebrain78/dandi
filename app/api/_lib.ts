// Shared helpers for the demo API (Vercel Node functions).
// Keys live only in Vercel environment variables (devnet-only, low value).
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

export const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
export const conn = new Connection(RPC_URL, "confirmed");

function loadKey(name: string): Keypair {
  const raw = process.env[name];
  if (!raw) throw new Error(`missing env ${name}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

export const funder = () => loadKey("FUNDER_SECRET");
export const issuer = () => loadKey("ISSUER_SECRET");
export const dusdcMint = () => new PublicKey(process.env.DUSDC_MINT || "2PS3Lp6DvcJw6tdVwGQHbY6btK59BGius2ZHrCWPo5gG");

// Best-effort per-instance rate limit (serverless instances are short-lived).
const hits = new Map<string, number[]>();
export function rateLimited(ip: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > max;
}

export function clientIp(req: any): string {
  const xf = req.headers?.["x-forwarded-for"];
  return (Array.isArray(xf) ? xf[0] : xf || "").split(",")[0].trim() || "unknown";
}

export function parsePubkey(s: unknown): PublicKey | null {
  try {
    return typeof s === "string" ? new PublicKey(s) : null;
  } catch {
    return null;
  }
}
