-- =============================================================================
-- A storefront cancellation no longer cancels an order that has money recorded
-- on it (2026-12-26, after order 305); staff are alerted instead.
--
-- 1. order_activities kind 'storefront_cancel_held'.
-- 2. notification type 'order.storefront_cancel_held'.
--
-- Purely additive: both lists only grow, so it is valid either side of the
-- deploy, but it must be applied BEFORE the new code runs.
-- Forward-only. Rollback guidance: ../../../../docs/runbooks/rollback.md
-- =============================================================================

ALTER TABLE public.order_activities
  DROP CONSTRAINT order_activities_kind_check;

ALTER TABLE public.order_activities
  ADD CONSTRAINT order_activities_kind_check CHECK (kind IN (
    'created','status_changed','assigned','edited','payment','item_added',
    'item_removed','follow_up_changed','merged','vendor_status_changed',
    'vendor_transferred','storefront_cancel_held'
  ));

ALTER TABLE public.notifications
  DROP CONSTRAINT notifications_type_check;

ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_type_check CHECK (type IN (
    'order.created', 'order.status_changed', 'payment.collected',
    'order.storefront_cancel_held',
    'order_vendor_group.assigned', 'order_vendor_group.unassigned',
    'message.received',
    'vendor_payout.requested', 'vendor_payout.confirmed', 'vendor_payout.cancelled'
  ));

ALTER TABLE public.notification_preferences
  DROP CONSTRAINT notification_preferences_type_check;

ALTER TABLE public.notification_preferences
  ADD CONSTRAINT notification_preferences_type_check CHECK (type IN (
    'order.created', 'order.status_changed', 'payment.collected',
    'order.storefront_cancel_held',
    'order_vendor_group.assigned', 'order_vendor_group.unassigned',
    'message.received',
    'vendor_payout.requested', 'vendor_payout.confirmed', 'vendor_payout.cancelled'
  ));
