
import { randomUUID } from 'node:crypto';
import {
  Entity,
  PrimaryKey,
  Property,
  Unique,
} from '@mikro-orm/decorators/legacy';

@Entity({ tableName: 'wallets' })
@Unique({
  properties: ['playerId', 'currency'],
})
export class Wallet {
  @PrimaryKey({ type: 'uuid' })
  id: string = randomUUID();

  @Property({ fieldName: 'player_id', length: 100, type: 'string' })
  playerId!: string;

  @Property({ length: 3, type: 'string' })
  currency!: string;

  @Property({ columnType: 'numeric(20,2)', type: 'string' })
  balance = '0.00';

  @Property({ type: 'number' })
  version = 1;

  @Property({ fieldName: 'created_at', type: 'Date', onCreate: () => new Date() })
  createdAt = new Date();

  @Property({
    fieldName: 'updated_at',
    type: 'Date',
    onCreate: () => new Date(),
    onUpdate: () => new Date(),
  })
  updatedAt = new Date();
}
