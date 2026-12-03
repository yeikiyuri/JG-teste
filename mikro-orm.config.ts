import { defineConfig } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { resolve } from 'node:path';
import { Wallet } from './src/wallets/entities/wallet.entity.js';

export default defineConfig({
  driver: PostgreSqlDriver,
  entities: [Wallet],
  host: process.env.DATABASE_HOST ?? 'localhost',
  port: Number(process.env.DATABASE_PORT ?? 5432),
  user: process.env.DATABASE_USER ?? 'jungle',
  password: process.env.DATABASE_PASSWORD ?? 'jungle_dev_password',
  dbName: process.env.DATABASE_NAME ?? 'jungle_wagering',
  migrations: {
    path: resolve(process.cwd(), 'dist', 'src', 'migrations'),
    pathTs: resolve(process.cwd(), 'src', 'migrations'),
    transactional: true,
    allOrNothing: true,
  },
});
