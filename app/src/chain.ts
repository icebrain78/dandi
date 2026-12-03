// Browser-side client for the Dandi program (devnet).
import * as anchorNs from "@anchor-lang/core";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ExtensionType,
  AccountState,
  getMintLen,
  createInitializeDefaultAccountStateInstruction,
  createInitializeMintInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  createTransferCheckedInstruction,
} from "@solana/spl-token";
import idl from "./idl.json";

const anchor: any = (anchorNs as any).AnchorProvider ? anchorNs : (anchorNs as any).default;
const BN = anchor.BN;
export const PROGRAM_ID = new PublicKey((idl as any).address);
export const USDC = 1_000_000;

export type Role = "supplier" | "buyer" | "classSociety" | "forwarder" | "investor" | "stranger";
export const ROLE_LABEL: Record<Role, string> = {
  supplier: "공급사 (부산 밸브 제조사)",
  buyer: "발주처 (조선소)",
  classSociety: "선급 검사관",
  forwarder: "포워더 (선적)",
  investor: "투자자 (KYC 완료)",
  stranger: "외부인 (KYC 없음)",
};

export interface Config {
  rpc: string;
  issuer: string;
  dusdcMint: string;
}

export interface Session {
  keys: Record<Role, Keypair>;
  noteMint?: Keypair;
  po?: PublicKey;
  poId?: number;
}

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddr = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

export async function loadConfig(): Promise<Config> {
  const r = await fetch("/api/config");
  if (!r.ok) throw new Error("설정을 불러오지 못했습니다");
  return r.json();
}

export function newSession(): Session {
  const roles: Role[] = ["supplier", "buyer", "classSociety", "forwarder", "investor", "stranger"];
  const keys = Object.fromEntries(roles.map((r) => [r, Keypair.generate()])) as Record<Role, Keypair>;
  return { keys };
}

export function saveSession(s: Session) {
  try {
    const o = {
      keys: Object.fromEntries(Object.entries(s.keys).map(([k, v]) => [k, Array.from(v.secretKey)])),
      noteMint: s.noteMint ? Array.from(s.noteMint.secretKey) : null,
      po: s.po?.toBase58() ?? null,
      poId: s.poId ?? null,
    };
    sessionStorage.setItem("dandi-session", JSON.stringify(o));
  } catch {
    /* storage unavailable: keep in memory only */
  }
}

export function restoreSession(): Session | null {
  try {
    const raw = sessionStorage.getItem("dandi-session");
    if (!raw) return null;
    const o = JSON.parse(raw);
    const keys = Object.fromEntries(
      Object.entries(o.keys).map(([k, v]) => [k, Keypair.fromSecretKey(Uint8Array.from(v as number[]))]),
    ) as Record<Role, Keypair>;
    return {
      keys,
      noteMint: o.noteMint ? Keypair.fromSecretKey(Uint8Array.from(o.noteMint)) : undefined,
      po: o.po ? new PublicKey(o.po) : undefined,
      poId: o.poId ?? undefined,
    };
  } catch {
    return null;
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem("dandi-session");
  } catch {
    /* ignore */
  }
}

class KeypairWallet {
  constructor(public payer: Keypair) {}
  get publicKey() {
    return this.payer.publicKey;
  }
  async signTransaction(tx: any) {
    tx.partialSign ? tx.partialSign(this.payer) : tx.sign([this.payer]);
    return tx;
  }
  async signAllTransactions(txs: any[]) {
    for (const t of txs) await this.signTransaction(t);
    return txs;
  }
}

export class Dandi {
  conn: Connection;
  cfg: Config;
  s: Session;
  constructor(cfg: Config, s: Session) {
    this.cfg = cfg;
    this.s = s;
    this.conn = new Connection(cfg.rpc, "confirmed");
  }

  program(as: Keypair) {
    const provider = new anchor.AnchorProvider(this.conn, new KeypairWallet(as), { commitment: "confirmed" });
    return new anchor.Program(idl as any, provider);
  }

  get usdcMint() {
    return new PublicKey(this.cfg.dusdcMint);
  }
  usdcAta(owner: PublicKey) {
    return getAssociatedTokenAddressSync(this.usdcMint, owner, false, TOKEN_PROGRAM_ID);
  }
  noteAta(owner: PublicKey) {
    return getAssociatedTokenAddressSync(this.s.noteMint!.publicKey, owner, false, TOKEN_2022_PROGRAM_ID);
  }
  get vault() {
    return getAssociatedTokenAddressSync(this.usdcMint, this.s.po!, true, TOKEN_PROGRAM_ID);
  }

  async fund(): Promise<string> {
    const k = this.s.keys;
    const r = await fetch("/api/fund", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        wallets: Object.values(k).map((x) => x.publicKey.toBase58()),
        usdcTo: [k.buyer, k.investor, k.stranger].map((x) => x.publicKey.toBase58()),
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "지급 실패");
    return j.signature;
  }

  async createPo(faceUsdc: number, discountBps: number): Promise<string[]> {
    const k = this.s.keys;
    const poId = Math.floor(Date.now() / 1000);
    const [po] = PublicKey.findProgramAddressSync(
      [Buffer.from("po"), k.supplier.publicKey.toBuffer(), new BN(poId).toArrayLike(Buffer, "le", 8)],
      PROGRAM_ID,
    );
    const noteMint = Keypair.generate();
    this.s.po = po;
    this.s.poId = poId;
    this.s.noteMint = noteMint;

    const mintLen = getMintLen([ExtensionType.DefaultAccountState]);
    const rent = await this.conn.getMinimumBalanceForRentExemption(mintLen);
    const supplierUsdc = this.usdcAta(k.supplier.publicKey);
    const setup = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: k.supplier.publicKey,
        newAccountPubkey: noteMint.publicKey,
        space: mintLen,
        lamports: rent,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeDefaultAccountStateInstruction(noteMint.publicKey, AccountState.Frozen, TOKEN_2022_PROGRAM_ID),
      createInitializeMintInstruction(noteMint.publicKey, 6, po, new PublicKey(this.cfg.issuer), TOKEN_2022_PROGRAM_ID),
      createAssociatedTokenAccountIdempotentInstruction(k.supplier.publicKey, this.vault, po, this.usdcMint, TOKEN_PROGRAM_ID),
      createAssociatedTokenAccountIdempotentInstruction(k.supplier.publicKey, supplierUsdc, k.supplier.publicKey, this.usdcMint, TOKEN_PROGRAM_ID),
    );
    const sig1 = await sendAndConfirmTransaction(this.conn, setup, [k.supplier, noteMint], { commitment: "confirmed" });

    const sig2 = await this.program(k.supplier)
      .methods.createPo({
        poId: new BN(poId),
        buyer: k.buyer.publicKey,
        faceValue: new BN(faceUsdc * USDC),
        discountBps,
        maturityTs: new BN(poId + 90 * 86400),
        milestones: [
          { label: "제작 완료", bps: 3000, verifier: k.classSociety.publicKey },
          { label: "선급 검사 합격", bps: 4000, verifier: k.classSociety.publicKey },
          { label: "선적 완료 (B/L)", bps: 3000, verifier: k.forwarder.publicKey },
        ],
      })
      .accounts({
        supplier: k.supplier.publicKey,
        issuer: new PublicKey(this.cfg.issuer),
        po,
        noteMint: noteMint.publicKey,
        usdcMint: this.usdcMint,
        supplierUsdc,
        vault: this.vault,
        noteTokenProgram: TOKEN_2022_PROGRAM_ID,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      } as any)
      .rpc();
    return [sig1, sig2];
  }

  async attest(signer: Role, index: number, docHash: Uint8Array): Promise<string> {
    return this.program(this.s.keys[signer])
      .methods.attestMilestone(index, Array.from(docHash))
      .accounts({ verifier: this.s.keys[signer].publicKey, po: this.s.po! } as any)
      .rpc();
  }

  /** Creates the investor's note account (frozen by default). */
  async openNoteAccount(who: Role): Promise<string | null> {
    const kp = this.s.keys[who];
    const ata = this.noteAta(kp.publicKey);
    if (await this.conn.getAccountInfo(ata)) return null;
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, ata, kp.publicKey, this.s.noteMint!.publicKey, TOKEN_2022_PROGRAM_ID),
    );
    return sendAndConfirmTransaction(this.conn, tx, [kp], { commitment: "confirmed" });
  }

  async requestKyc(who: Role): Promise<string | null> {
    const r = await fetch("/api/kyc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: this.s.keys[who].publicKey.toBase58(), noteMint: this.s.noteMint!.publicKey.toBase58() }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "KYC 실패");
    return j.signature ?? null;
  }

  async subscribe(who: Role, amountUsdc: number): Promise<string> {
    const kp = this.s.keys[who];
    return this.program(kp)
      .methods.subscribe(new BN(Math.round(amountUsdc * USDC)))
      .accounts({
        investor: kp.publicKey,
        po: this.s.po!,
        noteMint: this.s.noteMint!.publicKey,
        usdcMint: this.usdcMint,
        investorNote: this.noteAta(kp.publicKey),
        investorUsdc: this.usdcAta(kp.publicKey),
        supplierUsdc: this.usdcAta(this.s.keys.supplier.publicKey),
        noteTokenProgram: TOKEN_2022_PROGRAM_ID,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .rpc();
  }

  async transferNotes(from: Role, to: Role, amountUsdc: number): Promise<string> {
    const a = this.s.keys[from];
    const tx = new Transaction().add(
      createTransferCheckedInstruction(
        this.noteAta(a.publicKey),
        this.s.noteMint!.publicKey,
        this.noteAta(this.s.keys[to].publicKey),
        a.publicKey,
        Math.round(amountUsdc * USDC),
        6,
        [],
        TOKEN_2022_PROGRAM_ID,
      ),
    );
    return sendAndConfirmTransaction(this.conn, tx, [a], { commitment: "confirmed" });
  }

  async repay(amountUsdc: number): Promise<string> {
    const kp = this.s.keys.buyer;
    return this.program(kp)
      .methods.repay(new BN(Math.round(amountUsdc * USDC)))
      .accounts({
        payer: kp.publicKey,
        po: this.s.po!,
        usdcMint: this.usdcMint,
        payerUsdc: this.usdcAta(kp.publicKey),
        vault: this.vault,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .rpc();
  }

  async redeem(who: Role, amountUsdc: number): Promise<string> {
    const kp = this.s.keys[who];
    return this.program(kp)
      .methods.redeem(new BN(Math.round(amountUsdc * USDC)))
      .accounts({
        holder: kp.publicKey,
        po: this.s.po!,
        noteMint: this.s.noteMint!.publicKey,
        usdcMint: this.usdcMint,
        holderNote: this.noteAta(kp.publicKey),
        holderUsdc: this.usdcAta(kp.publicKey),
        vault: this.vault,
        noteTokenProgram: TOKEN_2022_PROGRAM_ID,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .rpc();
  }

  async fetchPo(): Promise<any | null> {
    if (!this.s.po) return null;
    try {
      return await (this.program(this.s.keys.supplier).account as any).purchaseOrder.fetch(this.s.po);
    } catch {
      return null;
    }
  }

  async usdcBalance(who: Role): Promise<number> {
    try {
      const b = await this.conn.getTokenAccountBalance(this.usdcAta(this.s.keys[who].publicKey));
      return Number(b.value.amount) / USDC;
    } catch {
      return 0;
    }
  }

  async noteBalance(who: Role): Promise<number> {
    if (!this.s.noteMint) return 0;
    try {
      const b = await this.conn.getTokenAccountBalance(this.noteAta(this.s.keys[who].publicKey));
      return Number(b.value.amount) / USDC;
    } catch {
      return 0;
    }
  }
}

export async function sha256(data: ArrayBuffer | string): Promise<Uint8Array> {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

export const hex = (u: Uint8Array | number[]) => Array.from(u).map((b) => b.toString(16).padStart(2, "0")).join("");

const ERR_KO: Record<string, string> = {
  ExceedsAttestedCap: "증빙된 범위를 넘는 발행입니다 (Proof of Weld 한도 초과)",
  NotVerifier: "지정된 검증자가 아닌 키의 서명입니다 (위조 증빙 차단)",
  AlreadyAttested: "이미 증빙된 마일스톤입니다",
  InvestorNotKyc: "KYC 승인되지 않은 지갑입니다 (발행사 승인 필요)",
  NotYetRepaid: "아직 발주처 상환금이 없습니다",
  OverRepay: "액면을 넘는 상환입니다",
  BadNoteMint: "채권 토큰 설정이 올바르지 않습니다",
  NoteMintNotFrozenByDefault: "채권 토큰이 기본 동결(KYC 게이트)이 아닙니다",
};

export function explainError(e: any): { code: string; message: string } {
  const code: string = e?.error?.errorCode?.code || "";
  if (code && ERR_KO[code]) return { code, message: ERR_KO[code] };
  const logs: string = (e?.logs || e?.transactionLogs || []).join("\n") + " " + String(e?.message || e);
  for (const k of Object.keys(ERR_KO)) if (logs.includes(k)) return { code: k, message: ERR_KO[k] };
  if (/frozen/i.test(logs) || /0x11\b/.test(logs)) {
    return { code: "AccountFrozen", message: "받는 계좌가 동결 상태입니다 (KYC 안 된 지갑으로는 이전 불가)" };
  }
  return { code: code || "Error", message: String(e?.message || e).slice(0, 200) };
}
