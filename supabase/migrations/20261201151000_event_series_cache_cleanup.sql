-- Keep cached range bounded when editing; resume no longer advances a generation cursor.
CREATE OR REPLACE FUNCTION public.edit_event_series(p_task_id uuid,p_scope text,p_operation text,p_start timestamptz DEFAULT NULL,p_end timestamptz DEFAULT NULL,p_title text DEFAULT NULL,p_color text DEFAULT NULL,p_set_color boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.tasks%ROWTYPE; r public.recurrence_rules%ROWTYPE; v_boundary timestamptz; v_base timestamptz; v_tz text; v_old text:=current_setting('app.series_refresh',true);
BEGIN
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
 SELECT * INTO t FROM public.tasks WHERE id=p_task_id AND user_id=auth.uid() FOR UPDATE;
 IF NOT FOUND OR t.recurrence_rule_id IS NULL THEN RAISE EXCEPTION 'Recurring event not found'; END IF;
 SELECT * INTO r FROM public.recurrence_rules WHERE id=t.recurrence_rule_id AND user_id=auth.uid() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Event series not found'; END IF;
 IF p_scope NOT IN ('this','following','all') OR p_operation NOT IN ('update','cancel') THEN RAISE EXCEPTION 'Invalid series operation'; END IF;
 IF t.status<>'ACTIVE' OR t.postponed_at IS NOT NULL OR t.is_strict OR COALESCE(t.has_proof,false) OR t.marked_completed_at IS NOT NULL OR t.event_start_at<=now() OR t.deadline<=now()
 OR EXISTS(SELECT 1 FROM public.ledger_entries WHERE task_id=t.id) THEN RAISE EXCEPTION 'This occurrence is locked by its accountability rules'; END IF;
 IF p_title IS NOT NULL AND length(btrim(p_title)) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Event title is required and must be at most 500 characters'; END IF;
 IF p_set_color AND p_color IS NOT NULL AND p_color NOT IN ('blue','red','yellow','green','purple','orange','brown','pink') THEN RAISE EXCEPTION 'Invalid color'; END IF;
 v_boundary:=CASE WHEN p_scope='all' THEN r.identity_start_at ELSE t.recurrence_original_start_at END;
 IF p_operation='cancel' THEN
  IF p_scope<>'this' THEN UPDATE public.recurrence_rules SET series_until=least(COALESCE(series_until,v_boundary),v_boundary),paused_at=CASE WHEN p_scope='all' THEN now() ELSE paused_at END WHERE id=r.id; END IF;
  UPDATE public.tasks SET status='DELETED',recurrence_exception=true,recurrence_paused=false WHERE recurrence_rule_id=r.id AND (p_scope<>'this' AND recurrence_original_start_at>=v_boundary OR id=t.id)
   AND (status='ACTIVE' OR recurrence_paused) AND event_start_at>now() AND NOT COALESCE(has_proof,false) AND postponed_at IS NULL AND NOT EXISTS(SELECT 1 FROM public.ledger_entries l WHERE l.task_id=tasks.id);
  INSERT INTO public.google_calendar_sync_outbox(user_id,task_id,intent,status,next_attempt_at)
   SELECT x.user_id,x.id,'UPSERT','PENDING',now() FROM public.tasks x JOIN public.google_calendar_connections c ON c.user_id=x.user_id
   WHERE x.recurrence_rule_id=r.id AND x.status='DELETED' AND x.google_sync_for_task
   AND (p_scope<>'this' AND x.recurrence_original_start_at>=v_boundary OR x.id=t.id)
   AND c.sync_app_to_google_enabled AND c.encrypted_refresh_token IS NOT NULL AND COALESCE(c.selected_calendar_id,'')<>''
   AND NOT EXISTS(SELECT 1 FROM public.google_calendar_sync_outbox b WHERE b.task_id=x.id AND b.intent='UPSERT' AND b.status IN ('PENDING','PROCESSING','FAILED'));
  INSERT INTO public.task_events(task_id,event_type,actor_id,from_status,to_status,metadata) VALUES(t.id,'GOOGLE_EVENT_CANCELLED',auth.uid(),'ACTIVE','DELETED',jsonb_build_object('scope',p_scope,'series_id',r.id));
  RETURN;
 END IF;
 IF p_start IS NULL OR p_end IS NULL OR p_end<p_start+interval '1 minute' OR p_start<now() OR p_end>greatest(t.deadline,t.event_end_at) THEN RAISE EXCEPTION 'Choose future event times within the accountability deadline'; END IF;
 IF p_scope='this' THEN
  UPDATE public.tasks SET event_start_at=p_start,event_end_at=p_end,google_event_start_at=CASE WHEN google_sync_for_task THEN p_start ELSE google_event_start_at END,google_event_end_at=CASE WHEN google_sync_for_task THEN p_end ELSE google_event_end_at END,title=COALESCE(btrim(p_title),title),event_color=CASE WHEN p_set_color THEN p_color ELSE event_color END,recurrence_exception=true WHERE id=t.id;
 ELSE
  v_tz:=COALESCE(NULLIF(r.timezone,''),'UTC');
  PERFORM set_config('app.series_refresh','on',true);
  IF p_scope='all' THEN
   v_base:=(((r.identity_start_at AT TIME ZONE v_tz)::date+((p_start AT TIME ZONE v_tz)::date-(t.recurrence_original_start_at AT TIME ZONE v_tz)::date))+(p_start AT TIME ZONE v_tz)::time) AT TIME ZONE v_tz;
   UPDATE public.recurrence_rules SET series_start_at=v_base,series_end_at=v_base+(p_end-p_start),title=COALESCE(btrim(p_title),title),event_color=CASE WHEN p_set_color THEN p_color ELSE event_color END,series_revision=series_revision+1 WHERE id=r.id;
  ELSE
   INSERT INTO public.event_series_versions(series_id,user_id,revision,effective_from,start_at,end_at,deadline,title,color)
   VALUES(r.id,r.user_id,r.series_revision,t.recurrence_original_start_at,p_start,p_end,t.deadline,COALESCE(btrim(p_title),t.title),CASE WHEN p_set_color THEN p_color ELSE t.event_color END)
   ON CONFLICT(series_id,revision,effective_from) DO UPDATE SET start_at=excluded.start_at,end_at=excluded.end_at,deadline=excluded.deadline,title=excluded.title,color=excluded.color;
  END IF;
  UPDATE public.tasks SET recurrence_exception=false WHERE id=t.id;
  PERFORM private.materialize_event_series(r.id,least(now(),p_start)-interval '1 day',greatest(now()+interval '90 days',p_end,(SELECT max(event_end_at)+interval '1 day' FROM public.tasks WHERE recurrence_rule_id=r.id)));
  PERFORM set_config('app.series_refresh',COALESCE(v_old,''),true);
 END IF;
END $$;

CREATE OR REPLACE FUNCTION public.set_recurrence_paused(
  p_task_id uuid,
  p_paused boolean,
  p_actor_user_client_instance_id uuid DEFAULT NULL
)
RETURNS TABLE (
  recurrence_rule_id uuid,
  paused_at timestamptz,
  state_changed boolean
)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_rule_id uuid;
  v_task_status text;
  v_existing_paused_at timestamptz;
  v_result_paused_at timestamptz;
  v_timezone text;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF p_actor_user_client_instance_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.user_client_instances
    WHERE id = p_actor_user_client_instance_id
      AND user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Invalid user client instance';
  END IF;

  SELECT
    rr.id,
    t.status,
    rr.paused_at,
    rr.timezone
  INTO
    v_rule_id,
    v_task_status,
    v_existing_paused_at,
    v_timezone
  FROM public.tasks t
  JOIN public.recurrence_rules rr ON rr.id = t.recurrence_rule_id
  WHERE t.id = p_task_id
    AND t.user_id = v_user_id
    AND rr.user_id = v_user_id
  FOR UPDATE OF rr;

  IF v_rule_id IS NULL THEN
    RAISE EXCEPTION 'Recurring task not found';
  END IF;

  IF p_paused = (v_existing_paused_at IS NOT NULL) THEN
    RETURN QUERY
    SELECT v_rule_id, v_existing_paused_at, false;
    RETURN;
  END IF;

  IF p_paused THEN
    v_result_paused_at := now();

    UPDATE public.recurrence_rules
    SET
      paused_at = v_result_paused_at,
      updated_at = v_result_paused_at
    WHERE id = v_rule_id
      AND user_id = v_user_id;
  ELSE
    v_result_paused_at := NULL;

    UPDATE public.recurrence_rules
    SET
      paused_at = NULL,
      updated_at = now()
    WHERE id = v_rule_id
      AND user_id = v_user_id;
  END IF;

  INSERT INTO public.task_events (
    task_id,
    event_type,
    actor_id,
    actor_user_client_instance_id,
    from_status,
    to_status,
    metadata
  )
  VALUES (
    p_task_id,
    CASE WHEN p_paused THEN 'REPETITION_PAUSED' ELSE 'REPETITION_RESUMED' END,
    v_user_id,
    p_actor_user_client_instance_id,
    v_task_status,
    v_task_status,
    jsonb_build_object('recurrence_rule_id', v_rule_id)
  );

  RETURN QUERY
  SELECT v_rule_id, v_result_paused_at, true;
END;
$$;
