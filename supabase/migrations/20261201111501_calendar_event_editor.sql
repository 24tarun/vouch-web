-- Preserve the existing calendar color picker for native events.
ALTER TABLE public.tasks ADD COLUMN event_color text CHECK (event_color IS NULL OR event_color IN ('blue','red','yellow','green','purple','orange','brown','pink'));
-- Historical time blocks remain editable event intervals, now at minute precision.
ALTER TABLE public.task_time_blocks DROP CONSTRAINT task_time_blocks_quarter_hour_check;
ALTER TABLE public.task_time_blocks ADD CONSTRAINT task_time_blocks_minute_check CHECK (
  extract(epoch FROM start_at)::bigint % 60 = 0 AND extract(epoch FROM end_at)::bigint % 60 = 0
  AND end_at >= start_at + interval '1 minute'
);
CREATE OR REPLACE FUNCTION private.validate_task_time_block()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_task record;
  v_rule record;
  v_times_changed boolean;
BEGIN
  NEW.updated_at := now();

  IF TG_OP = 'UPDATE' THEN
    IF NEW.user_id <> OLD.user_id THEN
      RAISE EXCEPTION 'Time block owner cannot change.';
    END IF;
    IF NEW.task_id IS DISTINCT FROM OLD.task_id
       OR NEW.recurrence_rule_id IS DISTINCT FROM OLD.recurrence_rule_id
       OR NEW.occurrence_deadline IS DISTINCT FROM OLD.occurrence_deadline THEN
      IF NOT (
        OLD.task_id IS NULL AND NEW.task_id IS NOT NULL AND NEW.recurrence_rule_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.tasks AS task
          WHERE task.id = NEW.task_id
            AND task.recurrence_rule_id = OLD.recurrence_rule_id
            AND task.deadline = OLD.occurrence_deadline
        )
      ) THEN
        RAISE EXCEPTION 'Time block cannot be moved to another task.';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  v_times_changed := TG_OP = 'INSERT'
    OR NEW.start_at IS DISTINCT FROM OLD.start_at
    OR NEW.end_at IS DISTINCT FROM OLD.end_at;

  IF NEW.task_id IS NOT NULL THEN
    SELECT task.user_id, task.status, task.deadline, task.google_sync_for_task, task.is_strict
      INTO v_task
      FROM public.tasks AS task WHERE task.id = NEW.task_id;
    IF NOT FOUND OR v_task.user_id <> NEW.user_id THEN
      RAISE EXCEPTION 'Task not found.';
    END IF;
    IF v_times_changed THEN
      IF v_task.status NOT IN ('ACTIVE', 'POSTPONED') THEN
        RAISE EXCEPTION 'Blocks can only be planned for active tasks.';
      END IF;
      IF v_task.is_strict THEN
        RAISE EXCEPTION 'Strict events are locked.';
      END IF;
      IF NEW.end_at > v_task.deadline THEN
        RAISE EXCEPTION 'A block cannot end after the task deadline.';
      END IF;
    END IF;
  ELSE
    SELECT rule.user_id, rule.paused_at, rule.google_sync_for_rule, rule.time_bound_for_rule
      INTO v_rule
      FROM public.recurrence_rules AS rule WHERE rule.id = NEW.recurrence_rule_id;
    IF NOT FOUND OR v_rule.user_id <> NEW.user_id THEN
      RAISE EXCEPTION 'Repeating task not found.';
    END IF;
    IF v_times_changed THEN
      IF v_rule.paused_at IS NOT NULL THEN
        RAISE EXCEPTION 'Paused repeating tasks cannot have time blocks.';
      END IF;
      IF COALESCE(v_rule.time_bound_for_rule, false) THEN
        RAISE EXCEPTION 'Strict recurring events are locked.';
      END IF;
      IF NEW.end_at > NEW.occurrence_deadline THEN
        RAISE EXCEPTION 'A block cannot end after the task deadline.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
