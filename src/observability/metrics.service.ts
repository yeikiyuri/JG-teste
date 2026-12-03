import { Injectable, Module } from '@nestjs/common';

@Injectable()
export class MetricsService {
  private readonly transactions = new Map<string, number>();
  private readonly retries = new Map<string, number>();
  private duplicates = 0;
  private deadLetterMessages = 0;
  private lockConflicts = 0;
  private processingCount = 0;
  private processingDurationMs = 0;
  private outboxLagSeconds = 0;

  recordTransaction(status: string): void {
    this.transactions.set(status, (this.transactions.get(status) ?? 0) + 1);
  }

  recordDuplicate(): void {
    this.duplicates += 1;
  }

  recordRetry(component: string): void {
    this.retries.set(component, (this.retries.get(component) ?? 0) + 1);
  }

  recordDeadLetter(): void {
    this.deadLetterMessages += 1;
  }

  recordLockConflict(): void {
    this.lockConflicts += 1;
  }

  observeProcessingDuration(milliseconds: number): void {
    this.processingCount += 1;
    this.processingDurationMs += milliseconds;
  }

  setOutboxLag(seconds: number): void {
    this.outboxLagSeconds = Math.max(0, seconds);
  }

  renderPrometheus(): string {
    const lines = [
      '# TYPE wagering_transactions_total counter',
      ...[...this.transactions.entries()].map(
        ([status, count]) =>
          `wagering_transactions_total{status="${status}"} ${count}`,
      ),
      '# TYPE wagering_duplicates_total counter',
      `wagering_duplicates_total ${this.duplicates}`,
      '# TYPE wagering_retries_total counter',
      ...[...this.retries.entries()].map(
        ([component, count]) =>
          `wagering_retries_total{component="${component}"} ${count}`,
      ),
      '# TYPE wagering_dlq_messages_total counter',
      `wagering_dlq_messages_total ${this.deadLetterMessages}`,
      '# TYPE wagering_lock_conflicts_total counter',
      `wagering_lock_conflicts_total ${this.lockConflicts}`,
      '# TYPE wagering_processing_duration_milliseconds summary',
      `wagering_processing_duration_milliseconds_count ${this.processingCount}`,
      `wagering_processing_duration_milliseconds_sum ${this.processingDurationMs}`,
      '# TYPE wagering_outbox_lag_seconds gauge',
      `wagering_outbox_lag_seconds ${this.outboxLagSeconds}`,
    ];
    return `${lines.join('\n')}\n`;
  }
}

@Module({
  providers: [MetricsService],
  exports: [MetricsService],
})
export class MetricsModule {}
