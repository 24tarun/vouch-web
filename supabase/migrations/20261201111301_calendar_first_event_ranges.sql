-- Events have their own scheduling boundaries. The legacy deadline remains the
-- accountability cutoff; proof, cost, voucher, recurrence and state are untouched.
ALTER TABLE public.tasks
  ADD COLUMN event_start_at timestamptz,
  ADD COLUMN event_end_at timestamptz;

CREATE OR REPLACE FUNCTION private.ensure_calendar_event_range()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_start timestamptz;
  v_end timestamptz;
  v_derive boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_derive := NEW.event_start_at IS NULL OR NEW.event_end_at IS NULL;
  ELSE
    IF NEW.event_start_at IS DISTINCT FROM OLD.event_start_at
       OR NEW.event_end_at IS DISTINCT FROM OLD.event_end_at THEN
      -- Existing voucher policies permit state transitions, not rescheduling.
      IF auth.uid() IS NOT NULL AND auth.uid() <> NEW.user_id THEN
        RAISE EXCEPTION 'Only the event owner can change its schedule.';
      END IF;
      v_derive := NEW.event_start_at IS NULL OR NEW.event_end_at IS NULL;
    ELSE
      v_derive := NEW.event_start_at IS NULL OR NEW.event_end_at IS NULL
        OR NEW.google_event_start_at IS DISTINCT FROM OLD.google_event_start_at
        OR NEW.google_event_end_at IS DISTINCT FROM OLD.google_event_end_at
        OR NEW.start_at IS DISTINCT FROM OLD.start_at
        OR (NEW.deadline IS DISTINCT FROM OLD.deadline
          AND OLD.event_start_at = date_trunc('minute', OLD.deadline)
          AND OLD.event_end_at = date_trunc('minute', OLD.deadline) + interval '1 minute');
    END IF;
  END IF;

  IF v_derive THEN
    v_start := CASE WHEN NEW.is_strict
      THEN COALESCE(NEW.start_at, NEW.google_event_start_at)
      ELSE COALESCE(NEW.google_event_start_at, NEW.start_at) END;
    v_end := COALESCE(NEW.google_event_end_at, NEW.deadline);
    IF v_start IS NOT NULL AND v_end > v_start THEN
      NEW.event_start_at := v_start;
      NEW.event_end_at := GREATEST(v_end, v_start + interval '1 minute');
    ELSE
      NEW.event_start_at := date_trunc('minute', NEW.deadline);
      NEW.event_end_at := NEW.event_start_at + interval '1 minute';
    END IF;
  END IF;

  IF NEW.event_start_at IS NULL OR NEW.event_end_at IS NULL
     OR NEW.event_end_at < NEW.event_start_at + interval '1 minute' THEN
    RAISE EXCEPTION 'An event must last at least one minute.';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.ensure_calendar_event_range() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER tasks_ensure_calendar_event_range
  BEFORE INSERT OR UPDATE OF deadline, start_at, google_event_start_at,
    google_event_end_at, event_start_at, event_end_at ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION private.ensure_calendar_event_range();

-- Abort the whole migration if backfilling changes any existing record data
-- other than the two new schedule columns.
DO $$
DECLARE
  v_before text;
  v_after text;
BEGIN
  SELECT md5(string_agg((to_jsonb(t) - 'event_start_at' - 'event_end_at')::text, '' ORDER BY t.id))
    INTO v_before FROM public.tasks t;
  UPDATE public.tasks SET event_start_at = event_start_at;
  SELECT md5(string_agg((to_jsonb(t) - 'event_start_at' - 'event_end_at')::text, '' ORDER BY t.id))
    INTO v_after FROM public.tasks t;
  IF v_before IS DISTINCT FROM v_after THEN
    RAISE EXCEPTION 'Event conversion changed existing accountability data.';
  END IF;
END;
$$;

ALTER TABLE public.tasks
  ALTER COLUMN event_start_at SET NOT NULL,
  ALTER COLUMN event_end_at SET NOT NULL,
  ADD CONSTRAINT tasks_event_range_check CHECK (event_end_at >= event_start_at + interval '1 minute');
CREATE INDEX tasks_user_event_start_idx ON public.tasks (user_id, event_start_at);
CREATE INDEX tasks_user_event_end_idx ON public.tasks (user_id, event_end_at);
COMMENT ON COLUMN public.tasks.event_start_at IS 'Canonical event start, independent of Google sync and accountability deadline.';
COMMENT ON COLUMN public.tasks.event_end_at IS 'Canonical event end. Deadline-only legacy records occupy their deadline minute.';
