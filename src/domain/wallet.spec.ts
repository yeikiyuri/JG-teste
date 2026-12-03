import { Money } from './money.js';
import { Wallet } from './wallet.js';

describe('Wallet', () => {
  const initialBalance = Money.from({ amount: '100.00', currency: 'BRL' });

  it('increments version only when a balance change succeeds', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance,
      at: new Date('2026-01-01T00:00:00Z'),
    });

    wallet.debit(Money.from({ amount: '25.00', currency: 'BRL' }));

    expect(wallet.balance.toString()).toBe('75.00');
    expect(wallet.version).toBe(2);
  });

  it('does not allow overdrafts or mismatched currencies', () => {
    const wallet = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance,
    });

    expect(() =>
      wallet.debit(Money.from({ amount: '101.00', currency: 'BRL' })),
    ).toThrow('Insufficient funds');
    expect(() =>
      wallet.credit(Money.from({ amount: '1.00', currency: 'USD' })),
    ).toThrow('Currency mismatch');
    expect(wallet.version).toBe(1);
  });
});
