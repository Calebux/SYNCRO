#![cfg(test)]

use super::*;
use crate::adversarial::{ReentrantToken, ReentrantTokenClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    xdr::{self, Limits, WriteXdr},
    Address, Bytes, Env, TryFromVal,
};
use std::rc::Rc;

const W: u64 = MIN_DISPUTE_WINDOW_SECS;

fn payment_channel(env: &Env) -> PaymentChannelContractClient<'static> {
    let id = env.register_contract(None, PaymentChannelContract);
    let client = PaymentChannelContractClient::new(env, &id);
    client.init(&Address::generate(env));
    client
}

fn account_address(env: &Env, key: [u8; 32]) -> Address {
    let account = xdr::ScAddress::Account(xdr::AccountId(
        xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256(key)),
    ));
    Address::try_from_val(env, &xdr::ScVal::Address(account)).unwrap()
}

fn add_account(env: &Env, address: &Address, balance: i64) {
    let account_id = match xdr::ScAddress::from(address) {
        xdr::ScAddress::Account(id) => id,
        _ => panic!("expected a Stellar account address"),
    };
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance,
            flags: 0,
            home_domain: Default::default(),
            inflation_dest: None,
            num_sub_entries: 0,
            seq_num: xdr::SequenceNumber(0),
            thresholds: xdr::Thresholds([1; 4]),
            signers: xdr::VecM::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
        last_modified_ledger_seq: 0,
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host().add_ledger_entry(&key, &entry, None).unwrap();
}

fn add_trustline(env: &Env, address: &Address, asset: &xdr::Asset) {
    let account_id = match xdr::ScAddress::from(address) {
        xdr::ScAddress::Account(id) => id,
        _ => panic!("expected a Stellar account address"),
    };
    let trust_asset = match asset.clone() {
        xdr::Asset::CreditAlphanum4(asset) => xdr::TrustLineAsset::CreditAlphanum4(asset),
        xdr::Asset::CreditAlphanum12(asset) => xdr::TrustLineAsset::CreditAlphanum12(asset),
        xdr::Asset::Native => panic!("native XLM does not have trustlines"),
    };
    let key = Rc::new(xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
        account_id: account_id.clone(),
        asset: trust_asset.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        data: xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
            account_id,
            asset: trust_asset,
            balance: 0,
            limit: i64::MAX,
            flags: xdr::TrustLineFlags::AuthorizedFlag as u32,
            ext: xdr::TrustLineEntryExt::V0,
        }),
        last_modified_ledger_seq: 0,
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host().add_ledger_entry(&key, &entry, None).unwrap();
}

fn native_sac(env: &Env) -> Address {
    let asset_xdr = xdr::Asset::Native.to_xdr(Limits::none()).unwrap();
    env.deployer()
        .with_stellar_asset(Bytes::from_slice(env, &asset_xdr))
        .deploy()
}

#[test]
fn channel_settles_native_xlm_sac() {
    let env = Env::default();
    env.mock_all_auths();
    let payer = account_address(&env, [1; 32]);
    let payee = account_address(&env, [2; 32]);
    add_account(&env, &payer, 20_000_000);
    add_account(&env, &payee, 20_000_000);
    let xlm = native_sac(&env);
    let channel = payment_channel(&env);

    let id = channel.open_channel(&payer, &payee, &xlm, &1_000_000, &W);
    channel.initiate_close(&id, &600_000, &400_000, &1, &payer);
    let stored = channel.get_channel(&id).unwrap();
    env.ledger().set_timestamp(stored.dispute_deadline + 1);
    channel.finalize(&id, &1);

    assert_eq!(channel.get_channel(&id).unwrap().state, ChannelState::Closed);
}

#[test]
fn classic_asset_sac_missing_trustline_can_be_retried() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let payer = Address::generate(&env);
    let payee = account_address(&env, [3; 32]);
    add_account(&env, &payee, 0);

    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = TokenClient::new(&env, &sac.address());
    StellarAssetClient::new(&env, &sac.address()).mint(&payer, &1_000);
    let channel = payment_channel(&env);
    let id = channel.open_channel(&payer, &payee, &sac.address(), &1_000, &W);
    channel.initiate_close(&id, &0, &1_000, &1, &payer);
    let closing = channel.get_channel(&id).unwrap();
    env.ledger().set_timestamp(closing.dispute_deadline + 1);

    assert_eq!(
        channel.try_finalize(&id, &1),
        Err(Ok(Error::TokenTransferFailed))
    );
    assert_eq!(channel.get_channel(&id).unwrap().state, ChannelState::Closing);
    assert_eq!(token.balance(&channel.address), 1_000);

    add_trustline(&env, &payee, &sac.asset());
    channel.finalize(&id, &1);
    assert_eq!(channel.get_channel(&id).unwrap().state, ChannelState::Closed);
    assert_eq!(token.balance(&payee), 1_000);
}

#[test]
fn custom_sep41_token_channel_settles() {
    let env = Env::default();
    env.mock_all_auths();
    let channel = payment_channel(&env);
    let token_id = env.register_contract(None, ReentrantToken);
    let token = ReentrantTokenClient::new(&env, &token_id);
    let payer = Address::generate(&env);
    let payee = Address::generate(&env);
    token.mint(&payer, &1_000);

    let id = channel.open_channel(&payer, &payee, &token_id, &1_000, &W);
    channel.initiate_close(&id, &250, &750, &1, &payer);
    let closing = channel.get_channel(&id).unwrap();
    env.ledger().set_timestamp(closing.dispute_deadline + 1);
    channel.finalize(&id, &1);

    assert_eq!(token.balance(&payer), 250);
    assert_eq!(token.balance(&payee), 750);
}
