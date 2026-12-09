import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { connect, transaction } from './db.js';

export async function migrate(pool: Pool, directory = 'database/migrations'): Promise<void> {
  const files = (await readdir(directory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
  const migrations = await Promise.all(files.map(async (file) => {
    const sql = await readFile(join(directory, file), 'utf8');
    return { file, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));

  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(37150801)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL
      )
    `);
    for (const { file, sql, checksum } of migrations) {
      const applied = await client.query<{ checksum: string }>(
        'SELECT checksum FROM schema_migrations WHERE name = $1', [file],
      );
      if (applied.rowCount) {
        if (applied.rows[0].checksum !== checksum) throw new Error(`Migration changed: ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations VALUES ($1, $2)', [file, checksum]);
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const pool = connect();
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
