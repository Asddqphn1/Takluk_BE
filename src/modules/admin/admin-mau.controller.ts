import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { successResponse, errorResponse } from '../../utils/api-response';
import { adminGuard, rows, type Row } from './admin.helpers';

const mauRouter = new Hono();
mauRouter.use('*', adminGuard);

// GET /api/admin/mau?year=2026&month=12 — pengguna aktif pada bulan terpilih
mauRouter.get('/', async (c) => {
  try {
    const now = new Date();
    const year = Number(c.req.query('year')) || now.getUTCFullYear();
    const month = Number(c.req.query('month')) || now.getUTCMonth() + 1;
    if (year < 2020 || year > 2100 || month < 1 || month > 12) {
      return errorResponse(c, 'VALIDATION_ERROR', 'Periode bulan/tahun tidak valid.', 422);
    }
    const start = `${year}-${String(month).padStart(2, '0')}-01`;

    const list = await rows(sql`
      SELECT
        u.id, u.full_name, u.email, u.university, u.semester, u.role, u.is_active,
        MAX(wh.last_watched_at) AS last_active,
        COUNT(DISTINCT wh.video_id)::int AS videos_watched,
        COUNT(*) FILTER (WHERE wh.is_completed)::int AS videos_completed,
        COALESCE(SUM(wh.total_watched_sec), 0)::int AS total_watched_sec
      FROM users u
      JOIN watch_histories wh ON wh.user_id = u.id
      WHERE wh.last_watched_at >= ${start}::date
        AND wh.last_watched_at < (${start}::date + interval '1 month')
      GROUP BY u.id
      ORDER BY last_active DESC;
    `);

    const months = await rows(sql`
      SELECT to_char(m, 'YYYY-MM') AS month,
             (SELECT COUNT(DISTINCT user_id) FROM watch_histories
               WHERE last_watched_at >= m AND last_watched_at < m + interval '1 month')::int AS mau
      FROM generate_series(
        date_trunc('year', now()),
        date_trunc('year', now()) + interval '11 months',
        interval '1 month'
      ) AS m
      ORDER BY m;
    `);

    return successResponse(
      c,
      {
        period: { year, month, label: `${year}-${String(month).padStart(2, '0')}` },
        total_active: list.length,
        items: list.map((r: Row) => ({
          id: r.id,
          full_name: r.full_name,
          email: r.email,
          university: r.university,
          semester: r.semester,
          role: r.role,
          is_active: r.is_active,
          last_active: r.last_active,
          videos_watched: r.videos_watched,
          videos_completed: r.videos_completed,
          total_watched_sec: r.total_watched_sec,
        })),
        available_months: months.map((r: Row) => ({ month: String(r.month), mau: Number(r.mau) })),
      },
      'Daftar pengguna aktif bulanan berhasil dimuat.'
    );
  } catch (err) {
    console.error('[ADMIN] mau error:', err);
    return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memuat daftar pengguna aktif.', 500);
  }
});

export default mauRouter;
