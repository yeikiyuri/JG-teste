import { Money } from './money.js';

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private currentBalance: Money,
    private currentVersion: number,
    public readonly createdAt: Date,
    private currentUpdatedAt: Date,
  ) {}

  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
    at?: Date;
  }): Wallet {
    if (!props.id || !props.playerId || props.initialBalance.isNegative()) {
      throw new Error('Invalid wallet properties');
    }

    const at = props.at ?? new Date();
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      at,
      at,
    );
  }

  static rehydrate(state: {
    id: string;
    playerId: string;
    currency: string;
    balance: Money;
    version: number;
    createdAt: Date;
    updatedAt: Date;
  }): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this.currentBalance;
  }

  get version(): number {
    return this.currentVersion;
  }

  get updatedAt(): Date {
    return this.currentUpdatedAt;
  }

  debit(amount: Money, at = new Date()): void {
    this.assertSameCurrency(amount);
    if (!amount.isPositive() || amount.isGreaterThan(this.currentBalance)) {
      throw new Error('Insufficient funds');
    }
    this.changeBalance(this.currentBalance.subtract(amount), at);
  }

  credit(amount: Money, at = new Date()): void {
    this.assertSameCurrency(amount);
    if (!amount.isPositive()) {
      throw new Error('Credit must be positive');
    }
    this.changeBalance(this.currentBalance.add(amount), at);
  }

  private changeBalance(balance: Money, at: Date): void {
    this.currentBalance = balance;
    this.currentVersion += 1;
    this.currentUpdatedAt = at;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new Error('Currency mismatch');
    }
  }
}
