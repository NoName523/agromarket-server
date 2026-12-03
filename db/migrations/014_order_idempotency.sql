DO $migration$
BEGIN
  ALTER TABLE public.purchase_orders ADD COLUMN IF NOT EXISTS idempotency_key uuid;
  ALTER TABLE public.purchase_orders ALTER COLUMN idempotency_key SET DEFAULT gen_random_uuid();
  UPDATE public.purchase_orders SET idempotency_key = gen_random_uuid() WHERE idempotency_key IS NULL;
  ALTER TABLE public.purchase_orders ALTER COLUMN idempotency_key SET NOT NULL;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.purchase_orders'::regclass
      AND conname = 'purchase_orders_user_idempotency_key_unique'
  ) THEN
    ALTER TABLE public.purchase_orders ADD CONSTRAINT purchase_orders_user_idempotency_key_unique
      UNIQUE (user_id, idempotency_key);
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.purchase_orders'::regclass
      AND conname = 'purchase_orders_user_idempotency_key_unique'
      AND contype = 'u' AND convalidated
      AND pg_get_constraintdef(oid) = 'UNIQUE (user_id, idempotency_key)'
  ) THEN
    RAISE EXCEPTION '014: incompatible idempotency constraint';
  END IF;
END;
$migration$;
