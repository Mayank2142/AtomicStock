import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';

export interface StoredResponse {
  statusCode: number;
  body: string;
}

interface ReplayRow {
  request_fingerprint: string;
  response_status: number | null;
  response_body: string | null;
}

export function response(statusCode: number, value: object): StoredResponse {
  return { statusCode, body: JSON.stringify(value) };
}

export function send(reply: FastifyReply, result: StoredResponse) {
  return reply.code(result.statusCode).type('application/json; charset=utf-8')
    .send(Buffer.from(result.body, 'utf8'));
}

export function parseKey(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : undefined;
}

export function fingerprint(input: object): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as Error & { code?: string }).code : undefined;
}

export function databaseUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  return Boolean(code && (code.startsWith('08') || [
    '57P01', '57P02', '57P03', '57014', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  ].includes(code))) || (error instanceof Error && [
    'timeout exceeded when trying to connect', 'Connection terminated unexpectedly',
  ].includes(error.message));
}

export class KeyLocked extends Error {}

export const retryResponse = response(503, { code: 'REQUEST_RETRY' });
export const admissionWaitMs = 8_000;
export const inFlightWaitMs = 40_000;

export async function readReplay(
  pool: Pool,
  operation: string,
  key: string,
  hash: string,
): Promise<StoredResponse | 'waiting' | undefined> {
  const { rows: [row] } = await pool.query<ReplayRow>(`
    SELECT request_fingerprint, response_status, response_body
    FROM idempotency_keys WHERE operation = $1 AND idempotency_key = $2
  `, [operation, key]);
  if (!row) return;
  if (row.request_fingerprint !== hash) return response(422, { code: 'IDEMPOTENCY_CONFLICT' });
  if (row.response_status === null || row.response_body === null) return 'waiting';
  return { statusCode: row.response_status, body: row.response_body };
}

export async function admitKey(
  client: PoolClient,
  operation: string,
  key: string,
  hash: string,
): Promise<boolean> {
  await client.query("SET LOCAL statement_timeout = '3s'");
  await client.query("SET LOCAL lock_timeout = '50ms'");
  const result = await client.query(`
    INSERT INTO idempotency_keys (operation, idempotency_key, request_fingerprint)
    VALUES ($1, $2, $3) ON CONFLICT DO NOTHING
  `, [operation, key, hash]).catch((error: unknown) => {
    if (errorCode(error) === '55P03') throw new KeyLocked();
    throw error;
  });
  await client.query("SET LOCAL lock_timeout = '500ms'");
  return result.rowCount === 1;
}

export async function completeKey(
  client: PoolClient,
  operation: string,
  key: string,
  result: StoredResponse,
): Promise<void> {
  await client.query(`
    UPDATE idempotency_keys
    SET status = 'COMPLETED', response_status = $3, response_body = $4
    WHERE operation = $1 AND idempotency_key = $2 AND status = 'IN_PROGRESS'
  `, [operation, key, result.statusCode, result.body]);
}

export async function backoff(minimumMs = 25): Promise<void> {
  await setTimeout(minimumMs + Math.floor(Math.random() * minimumMs * 2));
}
