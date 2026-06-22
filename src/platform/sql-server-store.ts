// src/platform/sql-server-store.ts
// Copyright 2026 Padgett Group.  SPDX-License-Identifier: Apache-2.0
import * as sql from 'mssql';
import type { IKeyValueStore } from '../lib/kv-store';

/**
 * IKeyValueStore backed by SQL Server (table dbo.mcp_kv).
 *
 * Single-tenant per instance: every operation is scoped to `tenant`, so the
 * five company instances share one table without seeing each other's rows.
 * Expiry is lazy — expired rows are filtered out on read and overwritten by
 * put(); an optional periodic sweep can purge them physically.
 *
 * The connection pool is injected: the app bootstrap owns driver selection
 * (msnodesqlv8, for Windows integrated auth) and pool lifecycle, keeping this
 * store driver-agnostic and easy to unit-test.
 */
export class SqlServerStore implements IKeyValueStore {
  constructor(
    private readonly pool: sql.ConnectionPool,
    private readonly tenant: string,
  ) {}

  async get(key: string): Promise<string | null> {
    const result = await this.pool
      .request()
      .input('tenant', sql.VarChar(32), this.tenant)
      .input('key', sql.NVarChar(256), key)
      .query(
        `SELECT value FROM dbo.mcp_kv
         WHERE tenant = @tenant AND [key] = @key
           AND (expires_at IS NULL OR expires_at > SYSUTCDATETIME());`,
      );
    return result.recordset.length ? (result.recordset[0].value as string) : null;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void> {
    const ttl = options?.expirationTtl ?? null;
    await this.pool
      .request()
      .input('tenant', sql.VarChar(32), this.tenant)
      .input('key', sql.NVarChar(256), key)
      .input('value', sql.NVarChar(sql.MAX), value)
      .input('ttl', sql.Int, ttl)
      .query(
        // Compute expiry from the DB clock (one clock, no app/DB skew).
        // MERGE WITH (HOLDLOCK) is a concurrency-safe single-row upsert.
        `DECLARE @exp DATETIME2 =
           CASE WHEN @ttl IS NULL THEN NULL
                ELSE DATEADD(second, @ttl, SYSUTCDATETIME()) END;
         MERGE dbo.mcp_kv WITH (HOLDLOCK) AS t
         USING (SELECT @tenant AS tenant, @key AS [key]) AS s
            ON t.tenant = s.tenant AND t.[key] = s.[key]
         WHEN MATCHED THEN
           UPDATE SET value = @value, expires_at = @exp, updated_at = SYSUTCDATETIME()
         WHEN NOT MATCHED THEN
           INSERT (tenant, [key], value, expires_at)
           VALUES (@tenant, @key, @value, @exp);`,
      );
  }

  async delete(key: string): Promise<void> {
    await this.pool
      .request()
      .input('tenant', sql.VarChar(32), this.tenant)
      .input('key', sql.NVarChar(256), key)
      .query(`DELETE FROM dbo.mcp_kv WHERE tenant = @tenant AND [key] = @key;`);
  }

  async list(options: { prefix: string; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }> {
    const PAGE_SIZE = 1000;
    // Escape LIKE wildcards (% _ [ \) so the prefix matches literally.
    const prefix =
      options.prefix.replace(/[\\%_\[]/g, (c) => '\\' + c) + '%';

    const result = await this.pool
      .request()
      .input('tenant', sql.VarChar(32), this.tenant)
      .input('prefix', sql.NVarChar(256), prefix)
      .input('cursor', sql.NVarChar(256), options.cursor ?? null)
      .input('page', sql.Int, PAGE_SIZE + 1) // fetch one extra to detect "more"
      .query(
        `SELECT TOP (@page) [key]
         FROM dbo.mcp_kv
         WHERE tenant = @tenant
           AND [key] LIKE @prefix ESCAPE '\\'
           AND (expires_at IS NULL OR expires_at > SYSUTCDATETIME())
           AND (@cursor IS NULL OR [key] > @cursor)
         ORDER BY [key];`,
      );

    const rows = result.recordset as Array<{ key: string }>;
    const hasMore = rows.length > PAGE_SIZE;
    const page = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
    return {
      keys: page.map((r) => ({ name: r.key })),
      list_complete: !hasMore,
      cursor: hasMore ? page[page.length - 1].key : undefined,
    };
  }
}
