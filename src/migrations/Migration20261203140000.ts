import { Migration } from '@mikro-orm/migrations';

export class Migration20261203140000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table "wallets" (
        "id" uuid primary key,
        "player_id" varchar(100) not null,
        "currency" char(3) not null check ("currency" ~ '^[A-Z]{3}$'),
        "balance" numeric(20, 2) not null default 0 check ("balance" >= 0),
        "version" integer not null default 1 check ("version" > 0),
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        constraint "wallets_player_currency_unique" unique ("player_id", "currency"),
        constraint "wallets_id_currency_unique" unique ("id", "currency"),
        constraint "wallets_id_player_currency_unique" unique ("id", "player_id", "currency")
      );

      create table "wager_transactions" (
        "id" uuid primary key,
        "provider_id" varchar(100) not null,
        "external_transaction_id" varchar(200) not null,
        "idempotency_key" varchar(255) not null unique,
        "payload_hash" char(64) not null,
        "wallet_id" uuid not null references "wallets" ("id"),
        "player_id" varchar(100) not null,
        "round_id" varchar(200) not null,
        "game_id" varchar(200) not null,
        "kind" varchar(12) not null check ("kind" in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        "amount" numeric(20, 2) not null check ("amount" > 0),
        "currency" char(3) not null check ("currency" ~ '^[A-Z]{3}$'),
        "reference_external_transaction_id" varchar(200),
        "reference_transaction_id" uuid,
        "status" varchar(24) not null check ("status" in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        "failure_code" varchar(64),
        "balance_after" numeric(20, 2) not null check ("balance_after" >= 0),
        "reference_attempts" integer not null default 0 check ("reference_attempts" >= 0),
        "next_reference_attempt_at" timestamptz,
        "created_at" timestamptz not null default now(),
        "processed_at" timestamptz,
        constraint "wager_transactions_provider_external_unique" unique ("provider_id", "external_transaction_id"),
        constraint "wager_transactions_reference_context_fk"
          foreign key (
            "reference_transaction_id", "provider_id", "player_id",
            "wallet_id", "round_id", "currency"
          )
          references "wager_transactions" (
            "id", "provider_id", "player_id", "wallet_id", "round_id", "currency"
          ),
        constraint "wager_transactions_id_currency_unique"
          unique ("id", "currency"),
        constraint "wager_transactions_reference_target_unique"
          unique ("id", "provider_id", "player_id", "wallet_id", "round_id", "currency")
      );
      create index "wager_transactions_pending_reference_idx"
        on "wager_transactions" ("next_reference_attempt_at")
        where "status" = 'PENDING_REFERENCE';
      create unique index "wager_transactions_reversal_unique"
        on "wager_transactions" ("reference_transaction_id", "kind")
        where "reference_transaction_id" is not null and "kind" in ('REFUND', 'ROLLBACK');

      create table "wallet_ledger_entries" (
        "id" uuid primary key,
        "wallet_id" uuid not null,
        "transaction_id" uuid not null unique,
        "direction" varchar(6) not null check ("direction" in ('DEBIT', 'CREDIT')),
        "amount" numeric(20, 2) not null check ("amount" > 0),
        "currency" char(3) not null check ("currency" ~ '^[A-Z]{3}$'),
        "balance_before" numeric(20, 2) not null check ("balance_before" >= 0),
        "balance_after" numeric(20, 2) not null check ("balance_after" >= 0),
        "created_at" timestamptz not null default now(),
        constraint "wallet_ledger_wallet_currency_fk"
          foreign key ("wallet_id", "currency")
          references "wallets" ("id", "currency"),
        constraint "wallet_ledger_transaction_currency_fk"
          foreign key ("transaction_id", "currency")
          references "wager_transactions" ("id", "currency"),
        constraint "wallet_ledger_balanced_check" check (
          ("direction" = 'CREDIT' and "balance_after" = "balance_before" + "amount")
          or ("direction" = 'DEBIT' and "balance_after" = "balance_before" - "amount")
        )
      );
      create index "wallet_ledger_wallet_created_idx"
        on "wallet_ledger_entries" ("wallet_id", "created_at" desc, "id" desc);

      create function "reject_ledger_mutation"() returns trigger language plpgsql as $$
      begin
        raise exception 'wallet ledger entries are immutable';
      end;
      $$;
      create trigger "wallet_ledger_immutable"
        before update or delete on "wallet_ledger_entries"
        for each row execute function "reject_ledger_mutation"();

      create table "inbox_messages" (
        "consumer_name" varchar(100) not null,
        "message_id" varchar(200) not null,
        "payload_hash" char(64) not null,
        "received_at" timestamptz not null default now(),
        "processed_at" timestamptz,
        primary key ("consumer_name", "message_id")
      );

      create table "outbox_messages" (
        "id" uuid primary key,
        "event_id" uuid not null unique,
        "aggregate_id" uuid not null,
        "event_type" varchar(100) not null,
        "payload" jsonb not null,
        "occurred_at" timestamptz not null,
        "attempts" integer not null default 0 check ("attempts" >= 0),
        "available_at" timestamptz not null default now(),
        "lease_until" timestamptz,
        "published_at" timestamptz
      );
      create index "outbox_pending_idx"
        on "outbox_messages" ("available_at", "occurred_at")
        where "published_at" is null;
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      drop table if exists "outbox_messages";
      drop table if exists "inbox_messages";
      drop trigger if exists "wallet_ledger_immutable" on "wallet_ledger_entries";
      drop table if exists "wallet_ledger_entries";
      drop function if exists "reject_ledger_mutation";
      drop table if exists "wager_transactions";
      drop table if exists "wallets";
    `);
  }
}
