-- =============================================================================
-- What the shopper chose on the storefront (2026-12-27).
--
-- 1. order_items.options — the line's own choices and free text (engraving,
--    wrapping, add-ons) as [{ "label", "value" }]. NULL = none.
-- 2. orders.delivery_phone_encrypted — the recipient's phone, only when it is
--    not the buyer's (a gift). Same AES-256-GCM token format as
--    delivery_line_encrypted; never plaintext.
-- 3. orders.gift_wrap_type — the wrap the shopper picked, as the store names it.
--
-- Purely additive and nullable: valid either side of the deploy.
-- Forward-only. Rollback guidance: ../../../../docs/runbooks/rollback.md
-- =============================================================================

ALTER TABLE public.order_items
  ADD COLUMN options jsonb,
  ADD CONSTRAINT order_items_options_check
    CHECK (options IS NULL OR jsonb_typeof(options) = 'array');

ALTER TABLE public.orders
  ADD COLUMN delivery_phone_encrypted text,
  ADD COLUMN gift_wrap_type           text;

COMMENT ON COLUMN public.order_items.options IS
  'Shopper choices and free text for this line from the storefront: [{label, value}]; NULL = none.';
COMMENT ON COLUMN public.orders.delivery_phone_encrypted IS
  'Encrypted recipient phone, set only when it differs from the buyer''s.';
COMMENT ON COLUMN public.orders.gift_wrap_type IS
  'The gift wrap the shopper picked, as named by the storefront.';
