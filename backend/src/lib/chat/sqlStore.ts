export interface ChatSqlAdapter {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): T[];
  transactionSync<T>(fn: () => T): T;
  deleteAll(): Promise<void>;
}

export class CloudflareSqlAdapter implements ChatSqlAdapter {
  constructor(private readonly storage: DurableObjectStorage) {}

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): T[] {
    return this.storage.sql
      .exec(query, ...bindings)
      .toArray() as T[];
  }

  transactionSync<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  async deleteAll(): Promise<void> {
    await this.storage.deleteAll();
  }
}
