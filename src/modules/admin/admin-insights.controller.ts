import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { env } from '../../config/env';
import { createJwt } from '../../utils/jwt';
import { successResponse, errorResponse } from '../../utils/api-response';
import { adminGuard, rows, clampMonths, UUID_RE, type Row } from './admin.helpers';

const insights = new Hono();
const ADMIN_SUB = '00000000-0000-0000-0000-000000000001';

// ── POST /api/admin/auth/login ──────────────────────────────
insights.post(
  '/auth/login',
  zValidator('json', z.object({ access_code: z.string().min(4) })),
  async (c) => {
    const { access_code } = c.req.valid('json');
    if (access_code !== env.ADMIN_ACCESS_CODE) {
      return errorResponse(c, 'INVALID_ACCESS_CODE', 'Kode akses admin salah.', 401);
    }
    const token = await createJwt(ADMIN_SUB, 'admin@takluk.id', 'ADMIN');
    return successResponse(c, { token, role: 'ADMIN' }, 'Berhasil masuk panel admin Takluk.');
  }
);

insights.use('/overview', adminGuard);
insights.use('/revenue', adminGuard);

// ── GET /api/admin/overview ─────────────────────────────────
insights.get('/overview', async (c) => {
  try {
    const months = clampMonths(c.req.query('months'));

    const kpiRows = await rows(sql`
      SELECT
        COUNT(*)::int AS total_users,
        COUNT(*) FILTER (WHERE is_active)::int AS active_accounts,
        COUNT(*) FILTER (WHERE role = 'TUTOR')::int AS total_tutors,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('month', now()))::int AS new_this_month,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('month', now()) - interval '1 month'
                           AND created_at < date_trunc('month', now()))::int AS new_last_month,
        COUNT(*) FILTER (WHERE created_at >= now() - make_interval(months => ${months}))::int AS new_in_range
      FROM users;
    `);
    const kpi = kpiRows[0] ?? {};

    const trend = await rows(sql`
      WITH months AS (
        SELECT generate_series(
          date_trunc('month', now()) - make_interval(months => ${months - 1}),
          date_trunc('month', now()),
          interval '1 month'
        ) AS m
      )
      SELECT
        to_char(m, 'YYYY-MM') AS month,
        (SELECT COUNT(DISTINCT wh.user_id) FROM watch_histories wh
          WHERE wh.last_watched_at >= m AND wh.last_watched_at < m + interval '1 month')::int AS mau,
        (SELECT COUNT(*) FROM users u
          WHERE u.created_at >= m AND u.created_at < m + interval '1 month')::int AS signups,
        (SELECT COALESCE(SUM(wh.total_watched_sec), 0) / 60 FROM watch_histories wh
          WHERE wh.last_watched_at >= m AND wh.last_watched_at < m + interval '1 month')::int AS watched_minutes
      FROM months
      ORDER BY m;
    `);

    const statusRows = await rows(sql`
      SELECT
        COUNT(*) FILTER (WHERE NOT u.is_active)::int AS suspended,
        COUNT(*) FILTER (
          WHERE u.is_active AND wh.last_active >= now() - interval '30 days'
        )::int AS active_30d,
        COUNT(*) FILTER (
          WHERE u.is_active AND wh.last_active IS NOT NULL AND wh.last_active < now() - interval '30 days'
        )::int AS dormant,
        COUNT(*) FILTER (WHERE u.is_active AND wh.last_active IS NULL)::int AS never_watched
      FROM users u
      LEFT JOIN (
        SELECT user_id, MAX(last_watched_at) AS last_active FROM watch_histories GROUP BY user_id
      ) wh ON wh.user_id = u.id;
    `);
    const status = statusRows[0] ?? {};

    const activity = await rows(sql`
      SELECT * FROM (
        SELECT 'SIGNUP' AS kind, u.full_name AS subject,
               'mendaftar sebagai mahasiswa baru' AS detail, u.created_at AS happened_at
        FROM users u
        UNION ALL
        SELECT 'WATCH' AS kind, u.full_name AS subject, v.title AS detail, wh.last_watched_at AS happened_at
        FROM watch_histories wh
        JOIN users u ON u.id = wh.user_id
        JOIN videos v ON v.id = wh.video_id
      ) feed
      ORDER BY happened_at DESC
      LIMIT 12;
    `);

    const totalUsers = Number(kpi.total_users ?? 0);
    const latestMau = Number(trend.at(-1)?.mau ?? 0);
    const prevMau = Number(trend.at(-2)?.mau ?? 0);

    return successResponse(
      c,
      {
        range_months: months,
        kpi: {
          total_users: totalUsers,
          total_tutors: Number(kpi.total_tutors ?? 0),
          mau: latestMau,
          mau_growth_pct:
            prevMau > 0 ? Number((((latestMau - prevMau) / prevMau) * 100).toFixed(1)) : null,
          new_this_month: Number(kpi.new_this_month ?? 0),
          new_last_month: Number(kpi.new_last_month ?? 0),
          new_in_range: Number(kpi.new_in_range ?? 0),
          active_accounts: Number(kpi.active_accounts ?? 0),
          activity_ratio_pct: totalUsers > 0 ? Number(((latestMau / totalUsers) * 100).toFixed(1)) : 0,
        },
        trend: trend.map((r: Row) => ({
          month: String(r.month),
          mau: Number(r.mau),
          signups: Number(r.signups),
          watched_minutes: Number(r.watched_minutes),
        })),
        status_distribution: {
          active_30d: Number(status.active_30d ?? 0),
          dormant: Number(status.dormant ?? 0),
          never_watched: Number(status.never_watched ?? 0),
          suspended: Number(status.suspended ?? 0),
        },
        activity: activity.map((r: Row) => ({
          kind: String(r.kind),
          subject: String(r.subject),
          detail: String(r.detail),
          happened_at: String(r.happened_at),
        })),
      },
      'Ringkasan kesehatan produk Takluk berhasil dimuat.'
    );
  } catch (err) {
    console.error('[ADMIN] overview error:', err);
    return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memuat ringkasan dashboard.', 500);
  }
});

// ── GET /api/admin/revenue — pendapatan & jumlah pelanggan ───
insights.get('/revenue', async (c) => {
  try {
    const months = clampMonths(c.req.query('months'));

    const kpiRows = await rows(sql`
      SELECT
        (SELECT COALESCE(SUM(final_amount), 0) FROM transactions
          WHERE payment_status = 'SUCCESS')::bigint AS total_revenue_idr,
        (SELECT COALESCE(SUM(final_amount), 0) FROM transactions
          WHERE payment_status = 'SUCCESS'
            AND paid_at >= now() - make_interval(months => ${months}))::bigint AS revenue_in_range_idr,
        (SELECT COALESCE(SUM(final_amount), 0) FROM transactions
          WHERE payment_status = 'SUCCESS'
            AND paid_at >= date_trunc('month', now()))::bigint AS revenue_this_month_idr,
        (SELECT COALESCE(SUM(final_amount), 0) FROM transactions
          WHERE payment_status = 'SUCCESS'
            AND paid_at >= date_trunc('month', now()) - interval '1 month'
            AND paid_at < date_trunc('month', now()))::bigint AS revenue_last_month_idr,
        (SELECT COUNT(*) FROM users WHERE subscription_valid_until > now())::int AS active_subscribers,
        (SELECT COUNT(DISTINCT user_id) FROM transactions
          WHERE payment_status = 'SUCCESS')::int AS total_subscribers,
        (SELECT COUNT(*) FROM transactions
          WHERE payment_status = 'SUCCESS')::int AS paid_transactions,
        (SELECT COUNT(*) FROM transactions
          WHERE payment_status = 'PENDING' AND expires_at > now())::int AS pending_transactions;
    `);
    const kpi = kpiRows[0] ?? {};

    const trend = await rows(sql`
      WITH months AS (
        SELECT generate_series(
          date_trunc('month', now()) - make_interval(months => ${months - 1}),
          date_trunc('month', now()),
          interval '1 month'
        ) AS m
      )
      SELECT
        to_char(m, 'YYYY-MM') AS month,
        COALESCE((SELECT SUM(t.final_amount) FROM transactions t
          WHERE t.payment_status = 'SUCCESS'
            AND t.paid_at >= m AND t.paid_at < m + interval '1 month'), 0)::bigint AS revenue_idr,
        (SELECT COUNT(*) FROM transactions t
          WHERE t.payment_status = 'SUCCESS'
            AND t.paid_at >= m AND t.paid_at < m + interval '1 month')::int AS transactions,
        (SELECT COUNT(DISTINCT t.user_id) FROM transactions t
          WHERE t.payment_status = 'SUCCESS'
            AND t.paid_at >= m AND t.paid_at < m + interval '1 month')::int AS subscribers
      FROM months
      ORDER BY m;
    `);

    return successResponse(
      c,
      {
        range_months: months,
        kpi: {
          total_revenue_idr: Number(kpi.total_revenue_idr ?? 0),
          revenue_in_range_idr: Number(kpi.revenue_in_range_idr ?? 0),
          revenue_this_month_idr: Number(kpi.revenue_this_month_idr ?? 0),
          revenue_last_month_idr: Number(kpi.revenue_last_month_idr ?? 0),
          active_subscribers: Number(kpi.active_subscribers ?? 0),
          total_subscribers: Number(kpi.total_subscribers ?? 0),
          paid_transactions: Number(kpi.paid_transactions ?? 0),
          pending_transactions: Number(kpi.pending_transactions ?? 0),
        },
        trend: trend.map((r: Row) => ({
          month: String(r.month),
          revenue_idr: Number(r.revenue_idr),
          transactions: Number(r.transactions),
          subscribers: Number(r.subscribers),
        })),
      },
      'Laporan pendapatan Takluk berhasil dimuat.'
    );
  } catch (err) {
    console.error('[ADMIN] revenue error:', err);
    return errorResponse(c, 'INTERNAL_ERROR', 'Gagal memuat laporan pendapatan.', 500);
  }
});

export default insights;
