import { Pool, type PoolClient } from 'pg';

export function connect(databaseUrl = process.env.DATABASE_URL, max = 16): Pool {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: databaseUrl, max, connectionTimeoutMillis: 2_000, statement_timeout: 10_000 });
  // pg removes the idle client before emitting this event.
  pool.on('error', (error: Error) => console.warn('Idle PostgreSQL client disconnected', error.message));
  return pool;
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as Error & { code?: string }).code : undefined;
}

export function transactionConflict(error: unknown): boolean {
  return ['55P03', '40P01', '40001'].includes(errorCode(error) ?? '');
}

export function databaseUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  return Boolean(code && (code.startsWith('08') || [
    '57P01', '57P02', '57P03', '57014', '53300', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
    'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  ].includes(code))) || (error instanceof Error && [
    'timeout exceeded when trying to connect', 'Connection terminated unexpectedly', 'Connection terminated',
  ].includes(error.message));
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
