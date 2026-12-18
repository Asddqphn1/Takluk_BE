import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { sql, type SQL } from 'drizzle-orm';
import { successResponse, errorResponse } from '../../utils/api-response';
import { adminGuard, rows, UUID_RE, type Row } from './admin.helpers';

const usersRouter = new Hono();
usersRouter.use('*', adminGuard);

// Kolom yang diizinkan untuk sorting (cegah SQL injection lewat identifier)
const SORT_COLUMNS: Record<string, string> = {
  created_at: 'created_at',
  full_name: 'full_name',
  email: 'email',
  university: 'university',
  semester: 'semester',
  last_active: 'last_active',
  total_watched_sec: 'total_watched_sec',
};

const STATUS_FILTERS: Record<string, SQL> = {
  ACTIVE: sql`u.is_active AND last_active >= now() - interval '30 days'`,
  DORMANT: sql`u.is_active AND last_active IS NOT NULL AND last_active < now() - interval '30 days'`,
  NEVER_WATCHED: sql`u.is_active AND last_active IS NULL`,
  SUSPENDED: sql`NOT u.is_active`,
};

// GET /api/admin/users — daftar semua user + search, filter, sort, paginasi
usersRouter.get('/', async (c) => {
  try {
    const q = (c.req.query('q') ?? '').trim().slice(0, 80);
    const statusFilter = STATUS_FILTERS[c.req.query('status') ?? ''] ?? sql`TRUE`;
    const sortKey = SORT_COLUMNS[c.req.query('sort') ?? ''] ?? 'created_at';
    const order = c.req.query('order') === 'asc' ? sql`ASC` : sql`DESC`;
    const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
    const limit = Math.min(50, Math.max(5, Number(c.req.query('limit') ?? 10) || 10));

    const searchFilter = q
      ? sql`(u.full_name ILIKE ${'%' + q + '%'} OR u.email ILIKE ${'%' + q + '%'} OR u.nim ILIKE ${'%' + q + '%'})`
      : sql`TRUE`;

    const base = sql`
      SELECT
        u.id, u.full_name, u.email, u.nim, u.university, u.semester, u.role,
        u.is_active, u.subscription_valid_until, u.created_at,
        wh.last_active,
        COALESCE(wh.total_watched_sec, 0)::int AS total_watched_sec,
        COALESCE(wh.videos_watched, 0)::int AS videos_watched
      FROM users u
      LEFT JOIN (
        SELECT user_id, MAX(last_watched_at) AS last_active,
               SUM(total_watched_sec) AS total_watched_sec, COUNT(*) AS videos_watched
        FROM watch_histories GROUP BY user_id
      ) wh ON wh.user_id = u.id
      WHERE ${statusFilter} AND ${searchFilter}
    `;

    const countRows = await rows(sql`SELECT COUNT(*)::int AS total FROM (${base}) t;`);
    const list = await rows(
      sql`SELECT * FROM (${base}) t ORDER BY ${sql.raw(sortKey)} ${order} NULLS LAST
          LIMIT ${limit} OFFSET ${(page - 1) * limit};`
    );

    return successResponse(
      c,
      {
        items: list.map((r: Row) => ({
          id: r.id,
          full_name: r.full_name,
          email: r.email,
          nim: r.nim,
          university: r.university,
          semester: r.semester,
          role: r.role,
          is_active: r.is_active,
          subscription_valid_until: r.subscription_valid_until,
          created_at: r.created_at,
          last_active: r.last_active,
          total_watched_sec: r.total_watched_sec,
          videos_watched: r.videos_watched,
        })),
        meta: { page, limit, total: Number(countRows[0]?.total ?? 0) },
      },
      'Daftar pengguna Takluk berhasil dimuat.'
    );
  } catch (err) {
    console.error('[ADMIN] users list error:', err);
    return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memuat daftar pengguna.', 500);
  }
});

// GET /api/admin/users/:id — detail satu user + riwayat tonton terakhir
usersRouter.get('/:id', async (c) => {
  try {
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) {
      return errorResponse(c, 'VALIDATION_ERROR', 'ID pengguna tidak valid.', 422);
    }
    const profileRows = await rows(sql`
      SELECT u.id, u.full_name, u.email, u.nim, u.university, u.semester, u.role,
             u.phone_number, u.referral_code, u.is_active, u.subscription_valid_until,
             u.active_device_id, u.created_at,
             (SELECT MAX(last_watched_at) FROM watch_histories WHERE user_id = u.id) AS last_active,
             (SELECT COALESCE(SUM(total_watched_sec), 0) FROM watch_histories WHERE user_id = u.id)::int AS total_watched_sec,
             (SELECT COUNT(*) FROM watch_histories WHERE user_id = u.id)::int AS videos_watched,
             (SELECT COUNT(*) FROM watch_histories WHERE user_id = u.id AND is_completed)::int AS videos_completed
      FROM users u WHERE u.id = ${id} LIMIT 1;
    `);
    const profile = profileRows[0];
    if (!profile) {
      return errorResponse(c, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.', 404);
    }
    const history = await rows(sql`
      SELECT v.title, c.title AS course_title, wh.last_position_sec, wh.total_watched_sec,
             wh.is_completed, wh.last_watched_at
      FROM watch_histories wh
      JOIN videos v ON v.id = wh.video_id
      JOIN courses c ON c.id = v.course_id
      WHERE wh.user_id = ${id}
      ORDER BY wh.last_watched_at DESC LIMIT 8;
    `);
    return successResponse(c, { ...profile, recent_history: history }, 'Detail pengguna berhasil dimuat.');
  } catch (err) {
    console.error('[ADMIN] user detail error:', err);
    return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memuat detail pengguna.', 500);
  }
});

// PATCH /api/admin/users/:id — aktif/nonaktifkan akun
usersRouter.patch(
  '/:id',
  zValidator('json', z.object({ is_active: z.boolean() })),
  async (c) => {
    try {
      const id = c.req.param('id');
      if (!UUID_RE.test(id)) {
        return errorResponse(c, 'VALIDATION_ERROR', 'ID pengguna tidak valid.', 422);
      }
      const { is_active } = c.req.valid('json');
      const updated = await rows(sql`
        UPDATE users SET is_active = ${is_active}, updated_at = now()
        WHERE id = ${id} RETURNING id, full_name, is_active;
      `);
      if (!updated[0]) {
        return errorResponse(c, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan.', 404);
      }
      return successResponse(
        c,
        updated[0],
        is_active ? 'Akun pengguna diaktifkan kembali.' : 'Akun pengguna dinonaktifkan.'
      );
    } catch (err) {
      console.error('[ADMIN] update user error:', err);
      return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memperbarui status pengguna.', 500);
    }
  }
);

export default usersRouter;
