-- Default shipping cost and manual-order shipping price (2026-12-03).
--
-- One row per company (same shape as tax_settings): what the carrier usually
-- charges us for a shipment. It is copied onto `shipments.fee` when a shipment
-- is created, and each shipment's own fee can then be edited. Existing
-- shipments are untouched: they keep the fee they have.
--
-- `manual_order_fee_minor` is a different number: what the customer pays for
-- shipping on an order typed in by staff (80 EGP until changed). It only
-- prefills the order form; storefront orders bring their own price.
--
-- Forward-only, additive. Rollback: DROP TABLE public.shipping_settings
-- (see ../../../../docs/runbooks/rollback.md).

CREATE TABLE public.shipping_settings (
  company_id        uuid        NOT NULL,
  default_fee_minor bigint      NOT NULL DEFAULT 0,
  manual_order_fee_minor bigint NOT NULL DEFAULT 8000,
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipping_settings_pkey PRIMARY KEY (company_id),
  CONSTRAINT shipping_settings_default_fee_check CHECK (default_fee_minor >= 0),
  CONSTRAINT shipping_settings_manual_order_fee_check CHECK (manual_order_fee_minor >= 0),
  CONSTRAINT shipping_settings_company_fk FOREIGN KEY (company_id)
    REFERENCES public.companies (id) ON DELETE CASCADE
);

COMMENT ON TABLE public.shipping_settings IS
  'One row per company: the default carrier cost stamped on each new shipment and the shipping price prefilled on manual orders, integer minor units.';

ALTER TABLE public.shipping_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shipping_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY shipping_settings_tenant ON public.shipping_settings
  USING (company_id = app.current_company_id())
  WITH CHECK (company_id = app.current_company_id());

CREATE TRIGGER shipping_settings_touch_updated_at
  BEFORE UPDATE ON public.shipping_settings
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
