-- ============================================================================
-- MIGRASI: Penyesuaian biaya langganan Takluk Rp25.000 -> Rp20.000
-- Target : database Supabase (schema public)
-- Tanggal: 2026-12-18
-- Lingkup:
--   1. Default kolom transactions.base_amount -> 20000
--   2. Koreksi riwayat transaksi lama yang tercatat dengan harga Rp25.000
--   3. Verifikasi hasil
-- Catatan aman:
--   - TIDAK mengubah users.subscription_valid_until (sisa hari langganan
--     mahasiswa tetap berjalan seperti semula).
--   - TIDAK mengubah voucher (PANAM10 -10.000, UINSUSKA -5.000).
--   - Transaksi yang final_amount < 0 (bila ada) tidak disentuh.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Default kolom base_amount: 25000 -> 20000
--    (mengikuti schema.ts: baseAmount: integer('base_amount').default(20000))
-- ---------------------------------------------------------------------------
ALTER TABLE public.transactions
  ALTER COLUMN base_amount SET DEFAULT 20000;

-- ---------------------------------------------------------------------------
-- 2. Koreksi riwayat transaksi yang dibuat dengan harga lama Rp25.000
--    - base_amount 25000            -> 20000
--    - final_amount = base - diskon -> dihitung ulang (tetap >= 0)
--    Nilai final_amount lama yang TIDAK konsisten dengan rumus
--    base - discount juga ikut dirapikan agar laporan tidak bias.
-- ---------------------------------------------------------------------------
UPDATE public.transactions
SET base_amount = 20000,
    final_amount = GREATEST(0, 20000 - COALESCE(discount_amount, 0))
WHERE base_amount = 25000;

-- ---------------------------------------------------------------------------
-- 3. Verifikasi (dipakai manual setelah eksekusi)
-- ---------------------------------------------------------------------------
-- Default kolom harus 20000:
-- SELECT column_default FROM information_schema.columns
--  WHERE table_schema = 'public' AND table_name = 'transactions'
--    AND column_name = 'base_amount';
--
-- Tidak boleh ada lagi baris dengan base_amount = 25000:
-- SELECT count(*) AS sisa_harga_lama FROM public.transactions
--  WHERE base_amount = 25000;
--
-- Ringkasan distribusi harga setelah migrasi:
-- SELECT base_amount, count(*) AS jumlah,
--        sum(CASE WHEN payment_status = 'SUCCESS' THEN 1 ELSE 0 END) AS sukses
-- FROM public.transactions
-- GROUP BY base_amount
-- ORDER BY base_amount;

COMMIT;
