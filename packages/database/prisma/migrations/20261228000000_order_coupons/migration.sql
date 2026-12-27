-- =============================================================================
-- Coupons a storefront order used (2026-12-28), as [{ code, discountMinor }].
--
-- Information only: the line prices already arrive with the coupon taken off,
-- so this is deliberately NOT orders.discount, which would subtract it twice.
--
-- Additive and nullable: valid either side of the deploy.
-- Forward-only. Rollback guidance: ../../../../docs/runbooks/rollback.md
-- =============================================================================

ALTER TABLE public.orders
  ADD COLUMN coupons jsonb,
  ADD CONSTRAINT orders_coupons_check
    CHECK (coupons IS NULL OR jsonb_typeof(coupons) = 'array');

COMMENT ON COLUMN public.orders.coupons IS
  'Storefront coupons used: [{code, discountMinor}]. Already inside the line prices; never subtract from total.';
