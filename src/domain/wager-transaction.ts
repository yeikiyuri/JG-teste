import { Money } from './money.js';

export enum WagerTransactionKind {
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING',
  PendingReference = 'PENDING_REFERENCE',
  Processed = 'PROCESSED',
  Rejected = 'REJECTED',
  Failed = 'FAILED',
}

export enum FailureCode {
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  InvalidReferenceKind = 'INVALID_REFERENCE_KIND',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  ReferenceContextMismatch = 'REFERENCE_CONTEXT_MISMATCH',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  WalletNotFound = 'WALLET_NOT_FOUND',
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
}

export interface WagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt?: Date;
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private currentStatus: WagerTransactionStatus,
    private currentReferenceTransactionId?: string,
    private currentFailureCode?: FailureCode,
    private currentProcessedAt?: Date,
  ) {}

  static create(props: WagerTransactionProps): WagerTransaction {
    const requiresReference =
      props.kind === WagerTransactionKind.Refund ||
      props.kind === WagerTransactionKind.Rollback;
    if (
      props.kind === WagerTransactionKind.Opening ||
      !props.providerId ||
      !props.externalTransactionId ||
      !props.idempotencyKey ||
      !props.walletId ||
      !props.playerId ||
      !props.roundId ||
      !props.gameId ||
      !props.money.isPositive() ||
      (requiresReference && !props.referenceExternalTransactionId)
    ) {
      throw new Error('Invalid wager transaction properties');
    }

    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt ?? new Date(),
      WagerTransactionStatus.Pending,
    );
  }

  static rehydrate(state: {
    props: WagerTransactionProps;
    status: WagerTransactionStatus;
    referenceTransactionId?: string;
    failureCode?: FailureCode;
    processedAt?: Date;
  }): WagerTransaction {
    return new WagerTransaction(
      state.props.id,
      state.props.providerId,
      state.props.externalTransactionId,
      state.props.idempotencyKey,
      state.props.payloadHash,
      state.props.walletId,
      state.props.playerId,
      state.props.roundId,
      state.props.gameId,
      state.props.kind,
      state.props.money,
      state.props.referenceExternalTransactionId,
      state.props.createdAt ?? new Date(),
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this.currentStatus;
  }

  get referenceTransactionId(): string | undefined {
    return this.currentReferenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this.currentFailureCode;
  }

  get processedAt(): Date | undefined {
    return this.currentProcessedAt;
  }

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.assertTransitionable();
    this.currentStatus = WagerTransactionStatus.Processed;
    this.currentReferenceTransactionId = referenceTransactionId;
    this.currentProcessedAt = at;
  }

  markPendingReference(): void {
    this.assertTransitionable();
    this.currentStatus = WagerTransactionStatus.PendingReference;
  }

  reject(code: FailureCode): void {
    this.assertTransitionable();
    this.currentStatus = WagerTransactionStatus.Rejected;
    this.currentFailureCode = code;
  }

  fail(code: FailureCode): void {
    this.assertTransitionable();
    this.currentStatus = WagerTransactionStatus.Failed;
    this.currentFailureCode = code;
  }

  isTerminal(): boolean {
    return (
      this.currentStatus === WagerTransactionStatus.Processed ||
      this.currentStatus === WagerTransactionStatus.Rejected ||
      this.currentStatus === WagerTransactionStatus.Failed
    );
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return (
      this.kind === WagerTransactionKind.Refund ||
      this.kind === WagerTransactionKind.Rollback
    );
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  private assertTransitionable(): void {
    if (
      this.currentStatus !== WagerTransactionStatus.Pending &&
      this.currentStatus !== WagerTransactionStatus.PendingReference
    ) {
      throw new Error('Invalid transaction state transition');
    }
  }
}
