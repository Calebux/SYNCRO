-- Issue #1981: durable, atomic principal-wide daily spending caps.

CREATE TABLE IF NOT EXISTS public.principal_daily_caps (
  principal_public_key text PRIMARY KEY,
  daily_limit_stroops bigint NOT NULL CHECK (daily_limit_stroops > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.principal_daily_spend (
  principal_public_key text NOT NULL
    REFERENCES public.principal_daily_caps(principal_public_key) ON DELETE CASCADE,
  spend_day date NOT NULL,
  spent_stroops bigint NOT NULL DEFAULT 0 CHECK (spent_stroops >= 0),
  PRIMARY KEY (principal_public_key, spend_day)
);

CREATE TABLE IF NOT EXISTS public.principal_cap_reservations (
  reservation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_public_key text NOT NULL
    REFERENCES public.principal_daily_caps(principal_public_key) ON DELETE CASCADE,
  spend_day date NOT NULL,
  reserved_stroops bigint NOT NULL CHECK (reserved_stroops > 0),
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'committed', 'released')),
  actual_stroops bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_principal_cap_reservations_active
  ON public.principal_cap_reservations (principal_public_key, spend_day)
  WHERE status = 'reserved';

ALTER TABLE public.principal_daily_caps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.principal_daily_spend ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.principal_cap_reservations ENABLE ROW LEVEL SECURITY;

-- No direct client access. All mutations go through service-role RPCs.
REVOKE ALL ON public.principal_daily_caps FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.principal_daily_spend FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.principal_cap_reservations FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_principal_daily_cap(
  p_principal text,
  p_limit_stroops bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_principal IS NULL OR length(trim(p_principal)) = 0
     OR p_limit_stroops <= 0 THEN
    RAISE EXCEPTION 'invalid principal daily cap';
  END IF;

  INSERT INTO principal_daily_caps (principal_public_key, daily_limit_stroops)
  VALUES (p_principal, p_limit_stroops)
  ON CONFLICT (principal_public_key)
  DO UPDATE SET
    daily_limit_stroops = EXCLUDED.daily_limit_stroops,
    updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.clear_principal_daily_cap(p_principal text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM principal_daily_caps
  WHERE principal_public_key = p_principal;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_principal_daily_cap(
  p_principal text,
  p_amount_stroops bigint
)
RETURNS TABLE(reservation_id uuid, remaining_stroops bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit bigint;
  v_spent bigint;
  v_reserved bigint;
  v_day date := (now() AT TIME ZONE 'UTC')::date;
  v_id uuid;
BEGIN
  IF p_amount_stroops <= 0 THEN
    RAISE EXCEPTION 'reservation amount must be positive';
  END IF;

  SELECT daily_limit_stroops INTO v_limit
  FROM principal_daily_caps
  WHERE principal_public_key = p_principal
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, NULL::bigint;
    RETURN;
  END IF;

  SELECT COALESCE(spent_stroops, 0) INTO v_spent
  FROM principal_daily_spend
  WHERE principal_public_key = p_principal AND spend_day = v_day;

  SELECT COALESCE(SUM(reserved_stroops), 0)::bigint INTO v_reserved
  FROM principal_cap_reservations
  WHERE principal_public_key = p_principal
    AND spend_day = v_day AND status = 'reserved';

  IF p_amount_stroops > v_limit - v_spent - v_reserved THEN
    RAISE EXCEPTION 'principal_daily_cap_exceeded'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO principal_cap_reservations (
    principal_public_key, spend_day, reserved_stroops
  ) VALUES (p_principal, v_day, p_amount_stroops)
  RETURNING principal_cap_reservations.reservation_id INTO v_id;

  RETURN QUERY SELECT v_id, v_limit - v_spent - v_reserved - p_amount_stroops;
END;
$$;

CREATE OR REPLACE FUNCTION public.commit_principal_daily_cap(
  p_reservation_id uuid,
  p_actual_stroops bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reservation principal_cap_reservations%ROWTYPE;
BEGIN
  SELECT * INTO v_reservation
  FROM principal_cap_reservations
  WHERE reservation_id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND OR v_reservation.status <> 'reserved' THEN
    RETURN;
  END IF;

  IF p_actual_stroops < 0 OR p_actual_stroops > v_reservation.reserved_stroops THEN
    RAISE EXCEPTION 'actual spend exceeds reservation';
  END IF;

  INSERT INTO principal_daily_spend (
    principal_public_key, spend_day, spent_stroops
  ) VALUES (
    v_reservation.principal_public_key,
    (now() AT TIME ZONE 'UTC')::date,
    p_actual_stroops
  )
  ON CONFLICT (principal_public_key, spend_day)
  DO UPDATE SET spent_stroops =
    principal_daily_spend.spent_stroops + EXCLUDED.spent_stroops;

  UPDATE principal_cap_reservations
  SET status = 'committed',
      actual_stroops = p_actual_stroops,
      completed_at = now()
  WHERE reservation_id = p_reservation_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_principal_daily_cap(p_reservation_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE principal_cap_reservations
  SET status = 'released', completed_at = now()
  WHERE reservation_id = p_reservation_id AND status = 'reserved';
END;
$$;

CREATE OR REPLACE FUNCTION public.get_principal_daily_cap(p_principal text)
RETURNS TABLE(
  limit_stroops bigint,
  spent_stroops bigint,
  reserved_stroops bigint,
  remaining_stroops bigint
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    c.daily_limit_stroops,
    COALESCE(s.spent_stroops, 0)::bigint,
    COALESCE(r.reserved_stroops, 0)::bigint,
    c.daily_limit_stroops
      - COALESCE(s.spent_stroops, 0)
      - COALESCE(r.reserved_stroops, 0)
  FROM principal_daily_caps c
  LEFT JOIN principal_daily_spend s
    ON s.principal_public_key = c.principal_public_key
   AND s.spend_day = (now() AT TIME ZONE 'UTC')::date
  LEFT JOIN LATERAL (
    SELECT SUM(reserved_stroops)::bigint AS reserved_stroops
    FROM principal_cap_reservations
    WHERE principal_public_key = c.principal_public_key
      AND spend_day = (now() AT TIME ZONE 'UTC')::date
      AND status = 'reserved'
  ) r ON true
  WHERE c.principal_public_key = p_principal;
$$;

REVOKE ALL ON FUNCTION public.set_principal_daily_cap(text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_principal_daily_cap(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_principal_daily_cap(text, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.commit_principal_daily_cap(uuid, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_principal_daily_cap(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_principal_daily_cap(text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.set_principal_daily_cap(text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_principal_daily_cap(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_principal_daily_cap(text, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.commit_principal_daily_cap(uuid, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_principal_daily_cap(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_principal_daily_cap(text) TO service_role;
