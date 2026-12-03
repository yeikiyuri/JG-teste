import { Money } from './money.js';
import {
  LedgerDirection,
  WalletLedgerEntry,
} from './wallet-ledger-entry.js';

describe('WalletLedgerEntry', () => {
  it('rejects an entry whose before/movement/after arithmetic does not balance', () => {
    expect(() =>
      WalletLedgerEntry.create({
        walletId: 'wallet-1',
        transactionId: 'transaction-1',
        direction: LedgerDirection.Debit,
        money: Money.from({ amount: '10.00', currency: 'BRL' }),
        balanceBefore: Money.from({ amount: '100.00', currency: 'BRL' }),
        balanceAfter: Money.from({ amount: '95.00', currency: 'BRL' }),
      }),
    ).toThrow('Unbalanced wallet ledger entry');
  });
});
