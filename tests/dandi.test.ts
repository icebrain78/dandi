// End-to-end test of the Dandi program against a local validator (anchor test).
// Story: a Busan valve maker ships to a shipyard. Notes can only be issued for
// milestones a designated verifier has signed ("Proof of Weld").
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as anchor from "@anchor-lang/core";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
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
  createMint,
  createAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  mintTo,
  thawAccount,
  transferChecked,
  getAccount,
} from "@solana/spl-token";

const idl = JSON.parse(readFileSync(new URL("../idl/dandi.json", import.meta.url), "utf8"));
const provider = anchor.AnchorProvider.env();
anchor.setProvider(provider);
const program = new anchor.Program(idl, provider);
const conn = provider.connection;
const BN = (anchor as any).BN ?? (anchor as any).default.BN;
const USDC = 1_000_000; // 6 decimals

const sha256 = (s: string) => Array.from(createHash("sha256").update(s).digest());

// Localnet: airdrop. Devnet (public faucet closed): fund from the provider wallet.
const isLocal = /127\.0\.0\.1|localhost/.test(conn.rpcEndpoint);
async function fund(...kps: Keypair[]) {
  if (isLocal) {
    for (const kp of kps) {
      const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    return;
  }
  const tx = new Transaction();
  for (const kp of kps) {
    tx.add(SystemProgram.transfer({ fromPubkey: provider.wallet.publicKey, toPubkey: kp.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL }));
  }
  await provider.sendAndConfirm(tx);
}

async function expectError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e: any) {
    const s = String(e?.error?.errorCode?.code ?? "") + " " + String(e?.message ?? e) + " " + (e?.logs ?? []).join("\n");
    assert.ok(s.includes(code), `expected ${code}, got: ${s.slice(0, 400)}`);
    return;
  }
  assert.fail(`expected error ${code}, but call succeeded`);
}

test("Dandi: Proof of Weld lifecycle", async () => {
  const supplier = Keypair.generate(); // Busan valve maker
  const buyer = Keypair.generate(); // shipyard
  const issuer = Keypair.generate(); // securities firm (KYC / freeze authority)
  const classSociety = Keypair.generate(); // classification society inspector
  const forwarder = Keypair.generate(); // freight forwarder (B/L)
  const investor = Keypair.generate(); // KYC'd investor
  const stranger = Keypair.generate(); // not KYC'd, also tries to forge attestations
  await fund(supplier, buyer, issuer, classSociety, forwarder, investor, stranger);

  // Test USDC (classic SPL token)
  const usdcMint = await createMint(conn, issuer, issuer.publicKey, null, 6, undefined, undefined, TOKEN_PROGRAM_ID);
  const supplierUsdc = await createAssociatedTokenAccount(conn, supplier, usdcMint, supplier.publicKey);
  const buyerUsdc = await createAssociatedTokenAccount(conn, buyer, usdcMint, buyer.publicKey);
  const investorUsdc = await createAssociatedTokenAccount(conn, investor, usdcMint, investor.publicKey);
  const strangerUsdc = await createAssociatedTokenAccount(conn, stranger, usdcMint, stranger.publicKey);
  await mintTo(conn, issuer, usdcMint, buyerUsdc, issuer, 1_000 * USDC);
  await mintTo(conn, issuer, usdcMint, investorUsdc, issuer, 1_000 * USDC);
  await mintTo(conn, issuer, usdcMint, strangerUsdc, issuer, 1_000 * USDC);

  // PO PDA
  const poId = new BN(2412);
  const [po] = PublicKey.findProgramAddressSync(
    [Buffer.from("po"), supplier.publicKey.toBuffer(), poId.toArrayLike(Buffer, "le", 8)],
    program.programId,
  );

  // Note mint: Token-2022, DefaultAccountState = Frozen, mint authority = PO, freeze = issuer
  const noteMint = Keypair.generate();
  const mintLen = getMintLen([ExtensionType.DefaultAccountState]);
  const rent = await conn.getMinimumBalanceForRentExemption(mintLen);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: supplier.publicKey,
        newAccountPubkey: noteMint.publicKey,
        space: mintLen,
        lamports: rent,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeDefaultAccountStateInstruction(noteMint.publicKey, AccountState.Frozen, TOKEN_2022_PROGRAM_ID),
      createInitializeMintInstruction(noteMint.publicKey, 6, po, issuer.publicKey, TOKEN_2022_PROGRAM_ID),
    ),
    [supplier, noteMint],
  );

  // USDC vault owned by the PO PDA
  const vault = getAssociatedTokenAddressSync(usdcMint, po, true, TOKEN_PROGRAM_ID);
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(supplier.publicKey, vault, po, usdcMint, TOKEN_PROGRAM_ID),
    ),
    [supplier],
  );

  const face = new BN(100 * USDC); // 100 USDC face (stands for KRW 100M in the demo)
  await program.methods
    .createPo({
      poId,
      buyer: buyer.publicKey,
      faceValue: face,
      discountBps: 300, // 3% discount
      maturityTs: new BN(Math.floor(Date.now() / 1000) + 90 * 86400),
      milestones: [
        { label: "Fabrication complete", bps: 3000, verifier: classSociety.publicKey },
        { label: "Class inspection passed", bps: 4000, verifier: classSociety.publicKey },
        { label: "Shipped (B/L issued)", bps: 3000, verifier: forwarder.publicKey },
      ],
    })
    .accounts({
      supplier: supplier.publicKey,
      issuer: issuer.publicKey,
      po,
      noteMint: noteMint.publicKey,
      usdcMint,
      supplierUsdc,
      vault,
      noteTokenProgram: TOKEN_2022_PROGRAM_ID,
      usdcTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    } as any)
    .signers([supplier])
    .rpc();

  // Investor note accounts (created frozen by default)
  const investorNote = await createAssociatedTokenAccount(
    conn, investor, noteMint.publicKey, investor.publicKey, undefined, TOKEN_2022_PROGRAM_ID,
  );
  const strangerNote = await createAssociatedTokenAccount(
    conn, stranger, noteMint.publicKey, stranger.publicKey, undefined, TOKEN_2022_PROGRAM_ID,
  );

  const subscribe = (who: Keypair, note: PublicKey, usdc: PublicKey, amount: number) =>
    program.methods
      .subscribe(new BN(amount))
      .accounts({
        investor: who.publicKey,
        po,
        noteMint: noteMint.publicKey,
        usdcMint,
        investorNote: note,
        investorUsdc: usdc,
        supplierUsdc,
        noteTokenProgram: TOKEN_2022_PROGRAM_ID,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([who])
      .rpc();

  const attest = (who: Keypair, index: number, doc: string) =>
    program.methods
      .attestMilestone(index, sha256(doc))
      .accounts({ verifier: who.publicKey, po } as any)
      .signers([who])
      .rpc();

  // KYC investor: issuer thaws the account
  await thawAccount(conn, issuer, investorNote, noteMint.publicKey, issuer, [], undefined, TOKEN_2022_PROGRAM_ID);

  // 1) Nothing attested -> no issuance at all
  await expectError(subscribe(investor, investorNote, investorUsdc, 1 * USDC), "ExceedsAttestedCap");

  // 2) Forged attestation by a non-verifier is rejected
  await expectError(attest(stranger, 0, "fake-report.pdf"), "NotVerifier");
  // forwarder cannot sign the class-society milestone either
  await expectError(attest(forwarder, 1, "class-report.pdf"), "NotVerifier");

  // 3) Class society attests fabrication + inspection -> 70% cap opens
  await attest(classSociety, 0, "KR-FAB-2412-07.pdf");
  await attest(classSociety, 1, "KR-CLASS-INSPECTION-2412-07.pdf");
  await expectError(attest(classSociety, 1, "again.pdf"), "AlreadyAttested");
  let poAcc: any = await (program.account as any).purchaseOrder.fetch(po);
  assert.equal(poAcc.attestedBps, 7000);

  // 4) Non-KYC wallet cannot buy
  await expectError(subscribe(stranger, strangerNote, strangerUsdc, 10 * USDC), "InvestorNotKyc");

  // 5) KYC investor buys 60 notes -> supplier gets 58.2 USDC (3% discount)
  const supplierBefore = Number((await getAccount(conn, supplierUsdc)).amount);
  await subscribe(investor, investorNote, investorUsdc, 60 * USDC);
  const supplierAfter = Number((await getAccount(conn, supplierUsdc)).amount);
  assert.equal(supplierAfter - supplierBefore, 58.2 * USDC);
  assert.equal(Number((await getAccount(conn, investorNote, undefined, TOKEN_2022_PROGRAM_ID)).amount), 60 * USDC);

  // 6) Cannot exceed the attested 70%
  await expectError(subscribe(investor, investorNote, investorUsdc, 11 * USDC), "ExceedsAttestedCap");
  await subscribe(investor, investorNote, investorUsdc, 10 * USDC);

  // 7) Notes cannot leave the KYC perimeter (stranger's account is frozen)
  await assert.rejects(
    transferChecked(
      conn, investor, investorNote, noteMint.publicKey, strangerNote, investor, 1 * USDC, 6, [], undefined, TOKEN_2022_PROGRAM_ID,
    ),
  );

  // 8) Forwarder attests shipment (B/L) -> 100%
  await attest(forwarder, 2, "BL-PUSAN-ROTTERDAM-2412-07.pdf");
  await subscribe(investor, investorNote, investorUsdc, 30 * USDC);
  await expectError(subscribe(investor, investorNote, investorUsdc, 1), "ExceedsAttestedCap");

  // 9) Redeem before repayment fails
  const redeem = (amount: number) =>
    program.methods
      .redeem(new BN(amount))
      .accounts({
        holder: investor.publicKey,
        po,
        noteMint: noteMint.publicKey,
        usdcMint,
        holderNote: investorNote,
        holderUsdc: investorUsdc,
        vault,
        noteTokenProgram: TOKEN_2022_PROGRAM_ID,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([investor])
      .rpc();
  await expectError(redeem(1 * USDC), "NotYetRepaid");

  // 10) Shipyard repays face value; over-repayment rejected
  const repay = (amount: number) =>
    program.methods
      .repay(new BN(amount))
      .accounts({
        payer: buyer.publicKey,
        po,
        usdcMint,
        payerUsdc: buyerUsdc,
        vault,
        usdcTokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([buyer])
      .rpc();
  await repay(100 * USDC);
  await expectError(repay(1), "OverRepay");

  // 11) Investor redeems all 100 notes for 100 USDC (bought for 97)
  const invBefore = Number((await getAccount(conn, investorUsdc)).amount);
  await redeem(100 * USDC);
  const invAfter = Number((await getAccount(conn, investorUsdc)).amount);
  assert.equal(invAfter - invBefore, 100 * USDC);
  assert.equal(Number((await getAccount(conn, investorNote, undefined, TOKEN_2022_PROGRAM_ID)).amount), 0);

  poAcc = await (program.account as any).purchaseOrder.fetch(po);
  assert.equal(poAcc.minted.toNumber(), 100 * USDC);
  assert.equal(poAcc.repaid.toNumber(), 100 * USDC);
  assert.equal(poAcc.redeemed.toNumber(), 100 * USDC);
});
