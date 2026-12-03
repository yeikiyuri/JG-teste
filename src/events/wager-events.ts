import { MoneyProps } from '../domain/money.js';
import { LedgerDirection } from '../domain/wallet-ledger-entry.js';
import {
  IntegrationEvent,
  IntegrationEventProps,
} from './integration-event.js';

export interface WagerEventData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  status: string;
  failureCode?: string;
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerEventData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(
    props: IntegrationEventProps<WagerEventData>,
  ): WagerTransactionProcessed {
    return new WagerTransactionProcessed(props);
  }

  private constructor(props: IntegrationEventProps<WagerEventData>) {
    super(props);
  }
}

export class WagerTransactionRejected extends IntegrationEvent<WagerEventData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(
    props: IntegrationEventProps<WagerEventData>,
  ): WagerTransactionRejected {
    return new WagerTransactionRejected(props);
  }

  private constructor(props: IntegrationEventProps<WagerEventData>) {
    super(props);
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerEventData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(
    props: IntegrationEventProps<WagerEventData>,
  ): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference(props);
  }

  private constructor(props: IntegrationEventProps<WagerEventData>) {
    super(props);
  }
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  static from(
    props: IntegrationEventProps<WalletBalanceChangedData>,
  ): WalletBalanceChanged {
    return new WalletBalanceChanged(props);
  }

  private constructor(props: IntegrationEventProps<WalletBalanceChangedData>) {
    super(props);
  }
}
