ALTER TABLE public.task_time_blocks DROP CONSTRAINT task_time_blocks_color_check;
ALTER TABLE public.task_time_blocks ADD CONSTRAINT task_time_blocks_color_check
  CHECK (color IS NULL OR color IN ('blue', 'purple', 'green', 'teal', 'yellow', 'orange', 'red', 'pink', 'slate', 'brown'));
