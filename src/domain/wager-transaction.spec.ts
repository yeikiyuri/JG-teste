import { Money } from './money.js';
import {
  FailureCode,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './wager-transaction.js';

describe('WagerTransaction', () => {
  const props = {
    id: 'transaction-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    idempotencyKey: 'key-1',
    payloadHash: 'hash-1',
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Refund,
    money: Money.from({ amount: '5.00', currency: 'BRL' }),
  };

  it('requires references for refund and rollback operations', () => {
    expect(() => WagerTransaction.create(props)).toThrow(
      'Invalid wager transaction properties',
    );
  });

  it('allows only transitionable statuses and keeps terminal states immutable', () => {
    const transaction = WagerTransaction.create({
      ...props,
      referenceExternalTransactionId: 'bet-1',
    });
    transaction.markPendingReference();
    transaction.reject(FailureCode.ReferenceNotFound);

    expect(transaction.status).toBe(WagerTransactionStatus.Rejected);
    expect(() =>
      transaction.markProcessed(undefined, new Date()),
    ).toThrow('Invalid transaction state transition');
  });
});
