-- Dashboard visibility for future tasks. Purely presentational: no task data changes.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS show_future_tasks boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS future_tasks_horizon_days smallint;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_future_tasks_horizon_days_check
  CHECK (future_tasks_horizon_days IS NULL OR future_tasks_horizon_days BETWEEN 2 AND 365);

COMMENT ON COLUMN public.profiles.show_future_tasks IS 'When false, the task dashboard hides tasks due after tomorrow.';
COMMENT ON COLUMN public.profiles.future_tasks_horizon_days IS 'When set, hide future tasks due more than this many days from today.';
