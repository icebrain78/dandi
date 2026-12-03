//! Dandi (단디) — milestone-verified receivable notes on Solana.
//!
//! "Proof of Weld": a supplier's receivable can only be tokenized up to the share
//! of the order that a designated verifier (classification society inspector,
//! freight forwarder, ...) has attested on-chain with a document hash.
//!
//! Flow
//!   1. create_po        supplier registers a purchase order + milestones
//!   2. attest_milestone verifier signs a document hash -> issuance cap opens
//!   3. subscribe        KYC'd investor pays discounted USDC to supplier, receives notes
//!   4. repay            buyer pays face value (USDC) into the PO vault
//!   5. redeem           note holder burns notes, receives USDC 1:1 from vault
//!
//! Notes are Token-2022 mints with DefaultAccountState = Frozen; the issuer
//! (securities firm) is the freeze authority and thaws only KYC'd accounts, so
//! an un-KYC'd wallet can neither receive nor transfer notes.
#![allow(unexpected_cfgs)]
#![allow(deprecated)]

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::extension::default_account_state::DefaultAccountState;
use anchor_spl::token_2022::spl_token_2022::state::AccountState;
use anchor_spl::token_interface::{
    self, get_mint_extension_data, Burn, Mint, MintTo, TokenAccount, TokenInterface,
    TransferChecked,
};

declare_id!("GGpMRb4JyoQCPNZ8Qnt3xj2ckNPnu4LdeMnRu6xzBN9L");

pub const MAX_MILESTONES: usize = 4;
pub const BPS: u64 = 10_000;
pub const MAX_LABEL: usize = 32;

#[program]
pub mod dandi {
    use super::*;

    /// Supplier registers a purchase order. The note mint must already exist as a
    /// Token-2022 mint with DefaultAccountState=Frozen, mint authority = this PO PDA,
    /// and freeze authority = issuer (checked here).
    pub fn create_po(ctx: Context<CreatePo>, args: CreatePoArgs) -> Result<()> {
        require!(
            !args.milestones.is_empty() && args.milestones.len() <= MAX_MILESTONES,
            DandiError::BadMilestones
        );
        require!(args.face_value > 0, DandiError::ZeroAmount);
        require!(args.discount_bps < BPS as u16, DandiError::BadDiscount);
        let total: u64 = args.milestones.iter().map(|m| m.bps as u64).sum();
        require!(total == BPS, DandiError::BadMilestones);
        for m in &args.milestones {
            require!(m.bps > 0, DandiError::BadMilestones);
            require!(m.label.len() <= MAX_LABEL, DandiError::LabelTooLong);
        }

        // Note mint must be bound to this PO and the issuer, and must default to Frozen.
        let mint = &ctx.accounts.note_mint;
        require!(
            mint.mint_authority == Some(ctx.accounts.po.key()).into(),
            DandiError::BadNoteMint
        );
        require!(
            mint.freeze_authority == Some(ctx.accounts.issuer.key()).into(),
            DandiError::BadNoteMint
        );
        require!(mint.supply == 0, DandiError::BadNoteMint);
        require!(
            mint.decimals == ctx.accounts.usdc_mint.decimals,
            DandiError::BadNoteMint
        );
        let das = get_mint_extension_data::<DefaultAccountState>(&mint.to_account_info())
            .map_err(|_| error!(DandiError::NoteMintNotFrozenByDefault))?;
        require!(
            das.state == AccountState::Frozen as u8,
            DandiError::NoteMintNotFrozenByDefault
        );

        let po = &mut ctx.accounts.po;
        po.supplier = ctx.accounts.supplier.key();
        po.buyer = args.buyer;
        po.issuer = ctx.accounts.issuer.key();
        po.po_id = args.po_id;
        po.note_mint = mint.key();
        po.usdc_mint = ctx.accounts.usdc_mint.key();
        po.supplier_usdc = ctx.accounts.supplier_usdc.key();
        po.vault = ctx.accounts.vault.key();
        po.face_value = args.face_value;
        po.discount_bps = args.discount_bps;
        po.maturity_ts = args.maturity_ts;
        po.attested_bps = 0;
        po.minted = 0;
        po.repaid = 0;
        po.redeemed = 0;
        po.bump = ctx.bumps.po;
        po.milestones = args
            .milestones
            .into_iter()
            .map(|m| Milestone {
                label: m.label,
                bps: m.bps,
                verifier: m.verifier,
                attested: false,
                doc_hash: [0u8; 32],
                attested_at: 0,
            })
            .collect();

        emit!(PoCreated {
            po: po.key(),
            supplier: po.supplier,
            buyer: po.buyer,
            face_value: po.face_value,
        });
        Ok(())
    }

    /// Designated verifier attests a milestone with the SHA-256 of the evidence document.
    pub fn attest_milestone(ctx: Context<Attest>, index: u8, doc_hash: [u8; 32]) -> Result<()> {
        let po = &mut ctx.accounts.po;
        let i = index as usize;
        require!(i < po.milestones.len(), DandiError::BadMilestoneIndex);
        require!(doc_hash != [0u8; 32], DandiError::EmptyDocHash);
        let now = Clock::get()?.unix_timestamp;
        let m = &mut po.milestones[i];
        require_keys_eq!(
            m.verifier,
            ctx.accounts.verifier.key(),
            DandiError::NotVerifier
        );
        require!(!m.attested, DandiError::AlreadyAttested);
        m.attested = true;
        m.doc_hash = doc_hash;
        m.attested_at = now;
        let bps = m.bps;
        po.attested_bps = po
            .attested_bps
            .checked_add(bps)
            .ok_or(DandiError::Overflow)?;
        require!(po.attested_bps as u64 <= BPS, DandiError::Overflow);

        emit!(MilestoneAttested {
            po: po.key(),
            index,
            verifier: ctx.accounts.verifier.key(),
            doc_hash,
            attested_bps: po.attested_bps,
        });
        Ok(())
    }

    /// Investor buys `amount` notes (face units). Pays amount * (1 - discount) USDC to
    /// the supplier. Fails if the investor's note account is not thawed (no KYC) or if
    /// issuance would exceed the attested share of face value.
    pub fn subscribe(ctx: Context<Subscribe>, amount: u64) -> Result<()> {
        require!(amount > 0, DandiError::ZeroAmount);
        let po = &ctx.accounts.po;
        let cap = issuance_cap(po)?;
        let new_minted = po.minted.checked_add(amount).ok_or(DandiError::Overflow)?;
        require!(new_minted <= cap, DandiError::ExceedsAttestedCap);
        require!(
            ctx.accounts.investor_note.state == AccountState::Initialized,
            DandiError::InvestorNotKyc
        );
        let price = amount
            .checked_mul(BPS - po.discount_bps as u64)
            .ok_or(DandiError::Overflow)?
            / BPS;

        // investor -> supplier USDC
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.usdc_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.investor_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.supplier_usdc.to_account_info(),
                    authority: ctx.accounts.investor.to_account_info(),
                },
            ),
            price,
            ctx.accounts.usdc_mint.decimals,
        )?;

        // PO PDA mints notes to investor
        let supplier = po.supplier;
        let po_id = po.po_id.to_le_bytes();
        let bump = [po.bump];
        let seeds: &[&[u8]] = &[b"po", supplier.as_ref(), &po_id, &bump];
        token_interface::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.note_token_program.key(),
                MintTo {
                    mint: ctx.accounts.note_mint.to_account_info(),
                    to: ctx.accounts.investor_note.to_account_info(),
                    authority: ctx.accounts.po.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;

        let po = &mut ctx.accounts.po;
        po.minted = new_minted;
        emit!(Subscribed {
            po: po.key(),
            investor: ctx.accounts.investor.key(),
            notes: amount,
            paid: price,
            minted_total: new_minted,
        });
        Ok(())
    }

    /// Buyer (or anyone acting for them) pays USDC into the PO vault.
    pub fn repay(ctx: Context<Repay>, amount: u64) -> Result<()> {
        require!(amount > 0, DandiError::ZeroAmount);
        let po = &ctx.accounts.po;
        let new_repaid = po.repaid.checked_add(amount).ok_or(DandiError::Overflow)?;
        require!(new_repaid <= po.face_value, DandiError::OverRepay);
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.usdc_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.payer_usdc.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;
        let po = &mut ctx.accounts.po;
        po.repaid = new_repaid;
        emit!(Repaid {
            po: po.key(),
            payer: ctx.accounts.payer.key(),
            amount,
            repaid_total: new_repaid,
        });
        Ok(())
    }

    /// Note holder burns notes and receives the same amount of USDC from the vault.
    pub fn redeem(ctx: Context<Redeem>, amount: u64) -> Result<()> {
        require!(amount > 0, DandiError::ZeroAmount);
        let po = &ctx.accounts.po;
        let available = po.repaid.checked_sub(po.redeemed).ok_or(DandiError::Overflow)?;
        require!(amount <= available, DandiError::NotYetRepaid);

        token_interface::burn(
            CpiContext::new(
                ctx.accounts.note_token_program.key(),
                Burn {
                    mint: ctx.accounts.note_mint.to_account_info(),
                    from: ctx.accounts.holder_note.to_account_info(),
                    authority: ctx.accounts.holder.to_account_info(),
                },
            ),
            amount,
        )?;

        let supplier = po.supplier;
        let po_id = po.po_id.to_le_bytes();
        let bump = [po.bump];
        let seeds: &[&[u8]] = &[b"po", supplier.as_ref(), &po_id, &bump];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.usdc_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.holder_usdc.to_account_info(),
                    authority: ctx.accounts.po.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.usdc_mint.decimals,
        )?;

        let po = &mut ctx.accounts.po;
        po.redeemed = po.redeemed.checked_add(amount).ok_or(DandiError::Overflow)?;
        emit!(Redeemed {
            po: po.key(),
            holder: ctx.accounts.holder.key(),
            amount,
        });
        Ok(())
    }
}

pub fn issuance_cap(po: &PurchaseOrder) -> Result<u64> {
    let cap = (po.face_value as u128)
        .checked_mul(po.attested_bps as u128)
        .ok_or(DandiError::Overflow)?
        / BPS as u128;
    Ok(cap as u64)
}

// ---------------------------------------------------------------- accounts

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MilestoneArgs {
    pub label: String,
    pub bps: u16,
    pub verifier: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreatePoArgs {
    pub po_id: u64,
    pub buyer: Pubkey,
    pub face_value: u64,
    pub discount_bps: u16,
    pub maturity_ts: i64,
    pub milestones: Vec<MilestoneArgs>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Milestone {
    #[max_len(32)]
    pub label: String,
    pub bps: u16,
    pub verifier: Pubkey,
    pub attested: bool,
    pub doc_hash: [u8; 32],
    pub attested_at: i64,
}

#[account]
#[derive(InitSpace)]
pub struct PurchaseOrder {
    pub supplier: Pubkey,
    pub buyer: Pubkey,
    pub issuer: Pubkey,
    pub po_id: u64,
    pub note_mint: Pubkey,
    pub usdc_mint: Pubkey,
    pub supplier_usdc: Pubkey,
    pub vault: Pubkey,
    pub face_value: u64,
    pub discount_bps: u16,
    pub maturity_ts: i64,
    pub attested_bps: u16,
    pub minted: u64,
    pub repaid: u64,
    pub redeemed: u64,
    pub bump: u8,
    #[max_len(4)]
    pub milestones: Vec<Milestone>,
}

#[derive(Accounts)]
#[instruction(args: CreatePoArgs)]
pub struct CreatePo<'info> {
    #[account(mut)]
    pub supplier: Signer<'info>,
    /// CHECK: issuer (securities firm) key, recorded as freeze authority of the note mint.
    pub issuer: UncheckedAccount<'info>,
    #[account(
        init,
        payer = supplier,
        space = 8 + PurchaseOrder::INIT_SPACE,
        seeds = [b"po", supplier.key().as_ref(), &args.po_id.to_le_bytes()],
        bump
    )]
    pub po: Account<'info, PurchaseOrder>,
    #[account(mint::token_program = note_token_program)]
    pub note_mint: InterfaceAccount<'info, Mint>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: InterfaceAccount<'info, Mint>,
    #[account(
        token::mint = usdc_mint,
        token::authority = supplier,
        token::token_program = usdc_token_program
    )]
    pub supplier_usdc: InterfaceAccount<'info, TokenAccount>,
    /// USDC vault owned by the PO PDA (created by the client beforehand).
    #[account(
        token::mint = usdc_mint,
        token::authority = po,
        token::token_program = usdc_token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub note_token_program: Interface<'info, TokenInterface>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Attest<'info> {
    pub verifier: Signer<'info>,
    #[account(mut, seeds = [b"po", po.supplier.as_ref(), &po.po_id.to_le_bytes()], bump = po.bump)]
    pub po: Account<'info, PurchaseOrder>,
}

#[derive(Accounts)]
pub struct Subscribe<'info> {
    pub investor: Signer<'info>,
    #[account(
        mut,
        seeds = [b"po", po.supplier.as_ref(), &po.po_id.to_le_bytes()],
        bump = po.bump,
        has_one = note_mint,
        has_one = usdc_mint,
        has_one = supplier_usdc
    )]
    pub po: Account<'info, PurchaseOrder>,
    #[account(mut)]
    pub note_mint: InterfaceAccount<'info, Mint>,
    pub usdc_mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        token::mint = note_mint,
        token::authority = investor,
        token::token_program = note_token_program
    )]
    pub investor_note: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = investor,
        token::token_program = usdc_token_program
    )]
    pub investor_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub supplier_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub note_token_program: Interface<'info, TokenInterface>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"po", po.supplier.as_ref(), &po.po_id.to_le_bytes()],
        bump = po.bump,
        has_one = usdc_mint,
        has_one = vault
    )]
    pub po: Account<'info, PurchaseOrder>,
    pub usdc_mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = payer,
        token::token_program = usdc_token_program
    )]
    pub payer_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Redeem<'info> {
    pub holder: Signer<'info>,
    #[account(
        mut,
        seeds = [b"po", po.supplier.as_ref(), &po.po_id.to_le_bytes()],
        bump = po.bump,
        has_one = note_mint,
        has_one = usdc_mint,
        has_one = vault
    )]
    pub po: Account<'info, PurchaseOrder>,
    #[account(mut)]
    pub note_mint: InterfaceAccount<'info, Mint>,
    pub usdc_mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        token::mint = note_mint,
        token::authority = holder,
        token::token_program = note_token_program
    )]
    pub holder_note: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = usdc_mint,
        token::token_program = usdc_token_program
    )]
    pub holder_usdc: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub note_token_program: Interface<'info, TokenInterface>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
}

// ---------------------------------------------------------------- events

#[event]
pub struct PoCreated {
    pub po: Pubkey,
    pub supplier: Pubkey,
    pub buyer: Pubkey,
    pub face_value: u64,
}

#[event]
pub struct MilestoneAttested {
    pub po: Pubkey,
    pub index: u8,
    pub verifier: Pubkey,
    pub doc_hash: [u8; 32],
    pub attested_bps: u16,
}

#[event]
pub struct Subscribed {
    pub po: Pubkey,
    pub investor: Pubkey,
    pub notes: u64,
    pub paid: u64,
    pub minted_total: u64,
}

#[event]
pub struct Repaid {
    pub po: Pubkey,
    pub payer: Pubkey,
    pub amount: u64,
    pub repaid_total: u64,
}

#[event]
pub struct Redeemed {
    pub po: Pubkey,
    pub holder: Pubkey,
    pub amount: u64,
}

// ---------------------------------------------------------------- errors

#[error_code]
pub enum DandiError {
    #[msg("Milestones must be 1-4 entries, each > 0 bps, summing to 10000 bps")]
    BadMilestones,
    #[msg("Milestone label too long")]
    LabelTooLong,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Discount must be below 10000 bps")]
    BadDiscount,
    #[msg("Note mint must have the PO as mint authority, the issuer as freeze authority, zero supply and USDC decimals")]
    BadNoteMint,
    #[msg("Note mint must use DefaultAccountState = Frozen (KYC gate)")]
    NoteMintNotFrozenByDefault,
    #[msg("Milestone index out of range")]
    BadMilestoneIndex,
    #[msg("Document hash must not be empty")]
    EmptyDocHash,
    #[msg("Signer is not the designated verifier for this milestone")]
    NotVerifier,
    #[msg("Milestone already attested")]
    AlreadyAttested,
    #[msg("Issuance would exceed the attested share of face value (Proof of Weld)")]
    ExceedsAttestedCap,
    #[msg("Investor note account is frozen: KYC approval by the issuer is required")]
    InvestorNotKyc,
    #[msg("Repayment would exceed face value")]
    OverRepay,
    #[msg("Not enough repaid funds to redeem this amount")]
    NotYetRepaid,
    #[msg("Arithmetic overflow")]
    Overflow,
}
