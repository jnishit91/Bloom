-- 006: Critical security hardening
--
-- Fixes:
--  1. A signed-in user could update their own profiles.role to 'admin'.
--  2. A signed-in user could insert their own enrolment with
--     status='active'/'manual', bypassing payment entirely.
--  3. Adds a server-only AI usage ledger + atomic quota claim used by
--     /api/ai/chat, so AI spend is bounded per user.
--
-- Apply this to the live Supabase project (SQL Editor or Supabase CLI).
-- Deploying the app code alone does NOT change live RLS policies.

-- ── 1. Profiles: role (and id) can only be changed by the service role ──
CREATE OR REPLACE FUNCTION public.prevent_profile_privilege_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  -- Service role manages roles. Direct SQL (SQL Editor / CLI migrations)
  -- carries no PostgREST role claim, so auth.role() is NULL there.
  -- NOTE: do NOT check current_user here — this function is SECURITY
  -- DEFINER, so current_user is the function owner for every caller.
  IF auth.role() IS NULL OR auth.role() = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.role <> 'member' THEN
      RAISE EXCEPTION 'Only the service role can create a privileged profile'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id OR NEW.role <> OLD.role THEN
    RAISE EXCEPTION 'Profile id and role cannot be changed by the account holder'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_profile_privilege_escalation ON public.profiles;
CREATE TRIGGER prevent_profile_privilege_escalation
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_profile_privilege_escalation();

-- ── 2. Enrolments: only admins / the service role may create or change them ──
-- Checkout creates the pending row server-side with the service role after
-- authenticating the buyer; the Razorpay webhook (service role) activates it.
DROP POLICY IF EXISTS "Users create own enrollments" ON public.enrollments;

CREATE OR REPLACE FUNCTION public.prevent_enrollment_self_grant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF COALESCE(auth.role(), '') IN ('anon', 'authenticated')
     AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'Enrolments can only be created or changed by an admin or the payment service'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_enrollment_self_grant ON public.enrollments;
CREATE TRIGGER prevent_enrollment_self_grant
  BEFORE INSERT OR UPDATE ON public.enrollments
  FOR EACH ROW EXECUTE FUNCTION public.prevent_enrollment_self_grant();

-- ── 3. Profile creation: also copy the phone supplied at signup ──
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, avatar_url, phone)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data ->> 'full_name', NEW.raw_user_meta_data ->> 'name', ''),
    COALESCE(NEW.raw_user_meta_data ->> 'avatar_url', NEW.raw_user_meta_data ->> 'picture', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'phone', '')
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- ── 4. AI usage quota (server-only) ──
CREATE TABLE IF NOT EXISTS public.ai_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('chat', 'summarize', 'quiz')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_user_created
  ON public.ai_usage_events (user_id, created_at DESC);

ALTER TABLE public.ai_usage_events ENABLE ROW LEVEL SECURITY;
-- No policies for anon/authenticated: direct client access is denied.
REVOKE ALL ON public.ai_usage_events FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.ai_usage_events TO service_role;

CREATE OR REPLACE FUNCTION public.claim_ai_usage(
  p_user_id uuid,
  p_mode text,
  p_hourly_limit integer,
  p_daily_limit integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  hourly_count integer;
  daily_count integer;
BEGIN
  IF p_mode NOT IN ('chat', 'summarize', 'quiz')
     OR p_hourly_limit < 1 OR p_daily_limit < 1 THEN
    RETURN false;
  END IF;

  -- Serialise claims per user so parallel requests cannot race the quota.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  DELETE FROM public.ai_usage_events
  WHERE user_id = p_user_id
    AND created_at < now() - interval '2 days';

  SELECT
    count(*) FILTER (WHERE created_at >= now() - interval '1 hour'),
    count(*) FILTER (WHERE created_at >= now() - interval '1 day')
  INTO hourly_count, daily_count
  FROM public.ai_usage_events
  WHERE user_id = p_user_id
    AND created_at >= now() - interval '1 day';

  IF hourly_count >= p_hourly_limit OR daily_count >= p_daily_limit THEN
    RETURN false;
  END IF;

  INSERT INTO public.ai_usage_events (user_id, mode)
  VALUES (p_user_id, p_mode);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ai_usage(uuid, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_usage(uuid, text, integer, integer)
  TO service_role;
