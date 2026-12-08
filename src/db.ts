import { Pool, type PoolClient } from 'pg';

export function connect(databaseUrl = process.env.DATABASE_URL, max = 16): Pool {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: databaseUrl, max, connectionTimeoutMillis: 2_000 });
  // pg removes the idle client before emitting this event.
  pool.on('error', (error: Error) => console.warn('Idle PostgreSQL client disconnected', error.message));
  return pool;
}

export async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
