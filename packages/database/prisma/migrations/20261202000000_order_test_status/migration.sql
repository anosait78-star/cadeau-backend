-- =============================================================================
-- Order status `test` (2026-12-02).
--
-- An order placed only to try the system out. Terminal like `cancelled`, and
-- excluded from every figure (sales, revenue, collected cash, customer spend,
-- vendor sales) by the application's NON_COUNTING_STATUSES.
--
-- Purely additive: widens the closed-set CHECK by one value. Existing rows are
-- untouched, and the old code never writes `test`, so it stays valid either
-- side of the deploy. DROP/ADD inside one transaction; the table is small and
-- the re-validation scan is quick.
-- =============================================================================

ALTER TABLE public.orders DROP CONSTRAINT orders_status_check;

ALTER TABLE public.orders ADD CONSTRAINT orders_status_check CHECK (status IN (
  'new','confirming','processing','incomplete','ready','shipped',
  'delivered','completed','postponed','cancelled','returned','exchanged',
  'test'
));
