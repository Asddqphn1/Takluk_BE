import type { Context, Next } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { verifyJwt } from '../../utils/jwt';
import { errorResponse } from '../../utils/api-response';

export type Row = Record<string, string | number | boolean | null>;

export async function rows(query: ReturnType<typeof sql>): Promise<Row[]> {
  return ((await db.execute(query)) as unknown as Row[]) || [];
}

/** Guard khusus panel admin: JWT dengan role ADMIN. */
export async function adminGuard(c: Context, next: Next) {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return errorResponse(c, 'UNAUTHORIZED', 'Sesi admin tidak ditemukan. Silakan login dulu ya!', 401);
  }
  try {
    const payload = await verifyJwt(header.substring(7));
    if (payload.role !== 'ADMIN') {
      return errorResponse(c, 'FORBIDDEN', 'Halaman ini khusus admin Takluk.', 403);
    }
    await next();
  } catch {
    return errorResponse(c, 'INVALID_TOKEN', 'Sesi admin tidak valid. Silakan login kembali ya!', 401);
  }
}

export function clampMonths(raw: string | undefined): number {
  const n = Number(raw ?? 6);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 24) : 6;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
