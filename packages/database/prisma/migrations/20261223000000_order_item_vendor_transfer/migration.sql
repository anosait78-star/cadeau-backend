-- =============================================================================
-- Moving an order line from one vendor to another (2026-12-23).
--
-- 1. order_items.vendor_unit_cost_minor — what THIS line's vendor is paid per
--    unit, set when the line is transferred. The wholesale price lives on the
--    product variant, so without this the new vendor would be owed the old
--    vendor's price. NULL (every existing row) = use the variant's price.
-- 2. order_activities kind 'vendor_transferred'.
-- 3. notification type 'order_vendor_group.unassigned' (the vendor losing it).
--
-- Purely additive: no existing row changes, and the old code never reads or
-- writes any of it, so it is valid either side of the deploy.
-- Forward-only. Rollback guidance: ../../../../docs/runbooks/rollback.md
-- =============================================================================

ALTER TABLE public.order_items
  ADD COLUMN vendor_unit_cost_minor bigint,
  ADD CONSTRAINT order_items_vendor_unit_cost_check
    CHECK (vendor_unit_cost_minor IS NULL OR vendor_unit_cost_minor >= 0);

COMMENT ON COLUMN public.order_items.vendor_unit_cost_minor IS
  'Per-unit vendor price for this line only (minor units), set by a vendor transfer; NULL = the variant''s wholesale price.';

ALTER TABLE public.order_activities
  DROP CONSTRAINT order_activities_kind_check;

ALTER TABLE public.order_activities
  ADD CONSTRAINT order_activities_kind_check CHECK (kind IN (
    'created','status_changed','assigned','edited','payment','item_added',
    'item_removed','follow_up_changed','merged','vendor_status_changed',
    'vendor_transferred'
  ));

ALTER TABLE public.notifications
  DROP CONSTRAINT notifications_type_check;

ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_type_check CHECK (type IN (
    'order.created', 'order.status_changed', 'payment.collected',
    'order_vendor_group.assigned', 'order_vendor_group.unassigned',
    'message.received',
    'vendor_payout.requested', 'vendor_payout.confirmed', 'vendor_payout.cancelled'
  ));

ALTER TABLE public.notification_preferences
  DROP CONSTRAINT notification_preferences_type_check;

ALTER TABLE public.notification_preferences
  ADD CONSTRAINT notification_preferences_type_check CHECK (type IN (
    'order.created', 'order.status_changed', 'payment.collected',
    'order_vendor_group.assigned', 'order_vendor_group.unassigned',
    'message.received',
    'vendor_payout.requested', 'vendor_payout.confirmed', 'vendor_payout.cancelled'
  ));
