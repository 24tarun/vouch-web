-- A series describes the schedule; occurrences are an indexed, durable cache.
-- Existing task IDs, accountability deadlines, proofs, costs and ledger history stay intact.
ALTER TABLE public.recurrence_rules
  ADD COLUMN identity_start_at timestamptz,
  ADD COLUMN series_start_at timestamptz,
  ADD COLUMN series_end_at timestamptz,
  ADD COLUMN series_deadline_at timestamptz,
  ADD COLUMN materialize_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN series_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN series_until timestamptz,
  ADD COLUMN subtask_titles jsonb,
  ADD COLUMN event_color text;
ALTER TABLE public.tasks
  ADD COLUMN recurrence_original_start_at timestamptz,
  ADD COLUMN recurrence_exception boolean NOT NULL DEFAULT false,
  ADD COLUMN recurrence_paused boolean NOT NULL DEFAULT false;

WITH first_event AS (
  SELECT DISTINCT ON (recurrence_rule_id) recurrence_rule_id,
    event_start_at - (deadline - COALESCE(original_deadline,deadline)) AS original_start,
    event_end_at - (deadline - COALESCE(original_deadline,deadline)) AS original_end,
    COALESCE(original_deadline,deadline) AS original_cutoff, id
  FROM public.tasks WHERE recurrence_rule_id IS NOT NULL ORDER BY recurrence_rule_id,created_at,id
)
UPDATE public.recurrence_rules r SET identity_start_at=f.original_start,
  series_start_at=f.original_start,series_end_at=f.original_end,series_deadline_at=f.original_cutoff,
  subtask_titles=COALESCE((SELECT jsonb_agg(s.title ORDER BY s.created_at,s.id) FROM public.task_subtasks s WHERE s.parent_task_id=f.id),'[]')
FROM first_event f WHERE r.id=f.recurrence_rule_id;
UPDATE public.tasks t SET recurrence_original_start_at=
 (((COALESCE(t.original_deadline,t.deadline) AT TIME ZONE r.timezone)::date-((r.series_deadline_at AT TIME ZONE r.timezone)::date-(r.identity_start_at AT TIME ZONE r.timezone)::date))+(r.identity_start_at AT TIME ZONE r.timezone)::time) AT TIME ZONE r.timezone,
 recurrence_exception=(t.postponed_at IS NOT NULL OR t.event_start_at>now())
FROM public.recurrence_rules r WHERE t.recurrence_rule_id=r.id;
CREATE UNIQUE INDEX tasks_series_occurrence_unique ON public.tasks(recurrence_rule_id,recurrence_original_start_at)
WHERE recurrence_rule_id IS NOT NULL AND recurrence_original_start_at IS NOT NULL;
CREATE INDEX tasks_series_future_idx ON public.tasks(recurrence_rule_id,event_start_at) WHERE status='ACTIVE';

CREATE TABLE public.event_series_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id uuid NOT NULL REFERENCES public.recurrence_rules(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  revision integer NOT NULL,
  effective_from timestamptz NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL,
  title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500),
  color text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(series_id,revision,effective_from),
  CHECK(end_at>=start_at+interval '1 minute')
);
ALTER TABLE public.event_series_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY event_series_versions_owner_read ON public.event_series_versions FOR SELECT TO authenticated USING(user_id=(SELECT auth.uid()));
GRANT SELECT ON public.event_series_versions TO authenticated;
REVOKE ALL ON public.event_series_versions FROM anon;

-- Initialize stable identity from the first event; generation progress is never an anchor.
CREATE OR REPLACE FUNCTION public.assign_recurrence_task_iteration_number()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE r public.recurrence_rules%ROWTYPE;
BEGIN
 IF NEW.recurrence_rule_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO r FROM public.recurrence_rules WHERE id=NEW.recurrence_rule_id FOR UPDATE;
 IF NOT FOUND OR r.user_id<>NEW.user_id THEN RAISE EXCEPTION 'Series not found'; END IF;
 IF r.paused_at IS NOT NULL THEN RAISE EXCEPTION 'This event series is paused'; END IF;
 IF r.identity_start_at IS NULL THEN
  UPDATE public.recurrence_rules SET identity_start_at=NEW.event_start_at,series_start_at=NEW.event_start_at,
   series_end_at=NEW.event_end_at,series_deadline_at=NEW.deadline WHERE id=r.id;
 END IF;
 NEW.recurrence_original_start_at:=COALESCE(NEW.recurrence_original_start_at,NEW.event_start_at);
 UPDATE public.recurrence_rules SET latest_iteration=greatest(COALESCE(latest_iteration,0)+CASE WHEN NEW.iteration_number IS NULL THEN 1 ELSE 0 END,COALESCE(NEW.iteration_number,1)) WHERE id=r.id RETURNING latest_iteration INTO r.latest_iteration;
 NEW.iteration_number:=COALESCE(NEW.iteration_number,r.latest_iteration);
 RETURN NEW;
END $$;

CREATE FUNCTION private.mark_event_occurrence_exception() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF NEW.recurrence_rule_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.recurrence_original_start_at IS DISTINCT FROM OLD.recurrence_original_start_at THEN RAISE EXCEPTION 'Occurrence identity cannot change'; END IF;
 IF current_setting('app.series_refresh',true) IS DISTINCT FROM 'on' AND (
 NEW.event_start_at IS DISTINCT FROM OLD.event_start_at OR NEW.event_end_at IS DISTINCT FROM OLD.event_end_at
 OR NEW.deadline IS DISTINCT FROM OLD.deadline OR NEW.title IS DISTINCT FROM OLD.title
 OR NEW.event_color IS DISTINCT FROM OLD.event_color OR (NEW.status='DELETED' AND OLD.status<>'DELETED')) THEN NEW.recurrence_exception:=true; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER tasks_mark_series_exception BEFORE UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION private.mark_event_occurrence_exception();
REVOKE ALL ON FUNCTION private.mark_event_occurrence_exception() FROM PUBLIC,anon,authenticated;

-- The existing subtask trigger must not inherit the materializer's empty search path.
ALTER FUNCTION public.enforce_task_subtask_limit() SET search_path TO public,pg_temp;

-- One timezone-aware expansion engine is shared by reads, writes and background preparation.
CREATE FUNCTION private.expand_event_series(p_id uuid,p_from timestamptz,p_to timestamptz)
RETURNS TABLE(original_start timestamptz,event_start timestamptz,event_end timestamptz,cutoff timestamptz,ordinal integer,event_title text,event_color text)
LANGUAGE sql STABLE SET search_path='' AS $$
 WITH r AS (SELECT *,COALESCE(NULLIF(timezone,''),'UTC') tz,(identity_start_at AT TIME ZONE COALESCE(NULLIF(timezone,''),'UTC'))::date anchor,
  greatest(COALESCE((rule_config->>'interval')::integer,1),1) every_n FROM public.recurrence_rules WHERE id=p_id AND identity_start_at IS NOT NULL AND paused_at IS NULL),
 dates AS (SELECT r.*,d::date local_day FROM r CROSS JOIN LATERAL generate_series(r.anchor::timestamp,((p_to AT TIME ZONE r.tz)::date+366)::timestamp,interval '1 day') d),
 matches AS (SELECT *,((local_day+(identity_start_at AT TIME ZONE tz)::time) AT TIME ZONE tz) original FROM dates WHERE
 CASE rule_config->>'frequency'
 WHEN 'DAILY' THEN (local_day-anchor)%every_n=0
 WHEN 'CUSTOM' THEN CASE WHEN jsonb_array_length(COALESCE(rule_config->'days_of_week','[]'))>0 THEN extract(dow FROM local_day)::integer IN (SELECT value::integer FROM jsonb_array_elements_text(rule_config->'days_of_week')) AND ((local_day-anchor)/7)%every_n=0 ELSE (local_day-anchor)%every_n=0 END
 WHEN 'WEEKDAYS' THEN extract(isodow FROM local_day)<6
 WHEN 'WEEKLY' THEN ((local_day-extract(isodow FROM local_day)::integer+1)-(anchor-extract(isodow FROM anchor)::integer+1))/7%every_n=0 AND
  (CASE WHEN jsonb_array_length(COALESCE(rule_config->'days_of_week','[]'))>0 THEN extract(dow FROM local_day)::integer IN (SELECT value::integer FROM jsonb_array_elements_text(rule_config->'days_of_week')) ELSE extract(dow FROM local_day)=extract(dow FROM anchor) END)
 WHEN 'MONTHLY' THEN extract(day FROM local_day)=extract(day FROM anchor) AND ((extract(year FROM local_day)::integer-extract(year FROM anchor)::integer)*12+extract(month FROM local_day)::integer-extract(month FROM anchor)::integer)%every_n=0
 WHEN 'YEARLY' THEN extract(month FROM local_day)=extract(month FROM anchor) AND extract(day FROM local_day)=extract(day FROM anchor) AND (extract(year FROM local_day)::integer-extract(year FROM anchor)::integer)%every_n=0 ELSE false END),
 numbered AS (SELECT *,row_number() OVER(ORDER BY local_day)::integer n FROM matches WHERE (original AT TIME ZONE tz)::time=(identity_start_at AT TIME ZONE tz)::time),
 resolved AS (SELECT n.*,COALESCE(v.start_at,n.series_start_at) actual_base,COALESCE(v.end_at,n.series_end_at) end_base,COALESCE(v.deadline,n.series_deadline_at) cutoff_base,
  COALESCE((v.effective_from AT TIME ZONE n.tz)::date,n.anchor) base_day,COALESCE(v.title,n.title) resolved_title,CASE WHEN v.id IS NULL THEN n.event_color ELSE v.color END resolved_color
 FROM numbered n LEFT JOIN LATERAL(SELECT * FROM public.event_series_versions WHERE series_id=n.id AND revision=n.series_revision AND effective_from<=n.original ORDER BY effective_from DESC LIMIT 1) v ON true
 WHERE (n.series_until IS NULL OR n.original<n.series_until)
 AND (NOT(n.rule_config ? 'count') OR n.n<=(n.rule_config->>'count')::integer)
 AND (NOT(n.rule_config ? 'until') OR n.local_day<=(n.rule_config->>'until')::date)),
 timed AS (SELECT *,(((local_day+((actual_base AT TIME ZONE tz)::date-base_day))+(actual_base AT TIME ZONE tz)::time) AT TIME ZONE tz) actual_start,
 (((local_day+((cutoff_base AT TIME ZONE tz)::date-base_day))+(cutoff_base AT TIME ZONE tz)::time) AT TIME ZONE tz) actual_cutoff FROM resolved)
 SELECT original,actual_start,actual_start+(end_base-actual_base),actual_cutoff,n,resolved_title,resolved_color FROM timed
 WHERE actual_start<p_to AND actual_start+(end_base-actual_base)>p_from
 AND (actual_start AT TIME ZONE tz)::time=(actual_base AT TIME ZONE tz)::time;
$$;
REVOKE ALL ON FUNCTION private.expand_event_series(uuid,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION private.materialize_event_series(p_id uuid,p_from timestamptz,p_to timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.recurrence_rules%ROWTYPE; o record; t public.tasks%ROWTYPE; v_count integer:=0; v_changed boolean; v_old text:=current_setting('app.series_refresh',true); v_offsets jsonb; v_profile public.profiles%ROWTYPE; v_offset bigint; v_reminder timestamptz; v_source text; v_enabled boolean;
BEGIN
 SELECT * INTO r FROM public.recurrence_rules WHERE id=p_id AND paused_at IS NULL FOR UPDATE;
 IF NOT FOUND OR r.identity_start_at IS NULL THEN RETURN 0; END IF;
 IF r.subtask_titles IS NULL THEN
  SELECT COALESCE(jsonb_agg(s.title ORDER BY s.created_at,s.id),'[]') INTO r.subtask_titles FROM public.task_subtasks s WHERE s.parent_task_id=(SELECT id FROM public.tasks WHERE recurrence_rule_id=r.id ORDER BY created_at,id LIMIT 1);
  UPDATE public.recurrence_rules SET subtask_titles=r.subtask_titles WHERE id=r.id;
 END IF;
 SELECT * INTO v_profile FROM public.profiles WHERE id=r.user_id;
 PERFORM set_config('app.series_refresh','on',true);
 FOR o IN SELECT * FROM private.expand_event_series(p_id,p_from,p_to) LOOP
  SELECT * INTO t FROM public.tasks WHERE recurrence_rule_id=r.id AND recurrence_original_start_at=o.original_start;
  v_changed:=false;
  IF NOT FOUND THEN
   IF o.cutoff<r.materialize_from THEN CONTINUE; END IF;
   INSERT INTO public.tasks(user_id,voucher_id,title,description,failure_cost_cents,required_pomo_minutes,requires_proof,deadline,status,
    event_start_at,event_end_at,event_color,start_at,is_strict,google_sync_for_task,google_event_start_at,google_event_end_at,google_event_color_id,recurrence_rule_id,recurrence_original_start_at,iteration_number)
   VALUES(r.user_id,r.voucher_id,o.event_title,r.description,r.failure_cost_cents,r.required_pomo_minutes,r.requires_proof,o.cutoff,'ACTIVE',o.event_start,o.event_end,o.event_color,
    CASE WHEN r.time_bound_for_rule THEN o.event_start END,COALESCE(r.time_bound_for_rule,false),r.google_sync_for_rule,
    CASE WHEN r.google_sync_for_rule THEN o.event_start END,CASE WHEN r.google_sync_for_rule THEN o.event_end END,r.google_event_color_id,r.id,o.original_start,o.ordinal)
   RETURNING * INTO t;
   INSERT INTO public.task_subtasks(parent_task_id,user_id,title) SELECT t.id,r.user_id,value FROM jsonb_array_elements_text(r.subtask_titles);
   INSERT INTO public.task_events(task_id,event_type,actor_id,from_status,to_status,metadata) VALUES(t.id,'ACTIVE',r.user_id,'ACTIVE','ACTIVE',jsonb_build_object('source','event_series','series_id',r.id,'original_start',o.original_start));
   v_count:=v_count+1; v_changed:=true;
  ELSIF NOT t.recurrence_exception AND t.postponed_at IS NULL AND NOT EXISTS(SELECT 1 FROM public.ledger_entries WHERE task_id=t.id) AND t.status='ACTIVE' AND t.event_start_at>now() AND NOT COALESCE(t.has_proof,false) AND t.marked_completed_at IS NULL AND (
   t.event_start_at IS DISTINCT FROM o.event_start OR t.event_end_at IS DISTINCT FROM o.event_end OR t.deadline IS DISTINCT FROM o.cutoff OR t.title IS DISTINCT FROM o.event_title
   OR t.event_color IS DISTINCT FROM o.event_color OR t.voucher_id IS DISTINCT FROM r.voucher_id OR t.failure_cost_cents IS DISTINCT FROM r.failure_cost_cents OR t.requires_proof IS DISTINCT FROM r.requires_proof) THEN
   UPDATE public.tasks SET event_start_at=o.event_start,event_end_at=o.event_end,deadline=o.cutoff,title=o.event_title,event_color=o.event_color,
    voucher_id=r.voucher_id,failure_cost_cents=r.failure_cost_cents,requires_proof=r.requires_proof,
    start_at=CASE WHEN r.time_bound_for_rule THEN o.event_start END,google_event_start_at=CASE WHEN r.google_sync_for_rule THEN o.event_start END,google_event_end_at=CASE WHEN r.google_sync_for_rule THEN o.event_end END WHERE id=t.id RETURNING * INTO t;
   DELETE FROM public.task_reminders WHERE parent_task_id=t.id AND notified_at IS NULL;
   v_changed:=true;
  END IF;
  IF v_changed AND t.status='ACTIVE' THEN
   FOR v_offset,v_source,v_enabled IN VALUES(-3600000::bigint,'DEFAULT_DEADLINE_1H',COALESCE(v_profile.deadline_one_hour_warning_enabled,true)),(-600000::bigint,'DEFAULT_DEADLINE_10M',COALESCE(v_profile.deadline_final_warning_enabled,true)),(0::bigint,'DEFAULT_DEADLINE_DUE',COALESCE(v_profile.deadline_due_warning_enabled,true)) LOOP
    IF v_enabled THEN
     v_reminder:=t.deadline+v_offset*interval '1 millisecond';
     INSERT INTO public.task_reminders(parent_task_id,user_id,reminder_at,source,alarm_enabled,notified_at) VALUES(t.id,r.user_id,v_reminder,v_source,COALESCE(r.alarm_reminder_offsets_ms,'[]') @> to_jsonb(ARRAY[v_offset]),CASE WHEN v_reminder<=now() THEN now() END) ON CONFLICT(parent_task_id,reminder_at) DO NOTHING;
    END IF;
   END LOOP;
   FOR v_offset IN SELECT value::bigint FROM jsonb_array_elements_text(COALESCE(r.manual_reminder_offsets_ms,'[]')) LOOP
    v_reminder:=t.deadline+v_offset*interval '1 millisecond';
    INSERT INTO public.task_reminders(parent_task_id,user_id,reminder_at,source,alarm_enabled,notified_at) VALUES(t.id,r.user_id,v_reminder,'MANUAL',COALESCE(r.alarm_reminder_offsets_ms,'[]') @> to_jsonb(ARRAY[v_offset]),CASE WHEN v_reminder<=now() THEN now() END) ON CONFLICT(parent_task_id,reminder_at) DO NOTHING;
   END LOOP;
   IF r.google_sync_for_rule THEN
    INSERT INTO public.google_calendar_sync_outbox(user_id,task_id,intent,status,next_attempt_at)
    SELECT r.user_id,t.id,'UPSERT','PENDING',now() FROM public.google_calendar_connections c
    WHERE c.user_id=r.user_id AND c.sync_app_to_google_enabled AND c.encrypted_refresh_token IS NOT NULL AND COALESCE(c.selected_calendar_id,'')<>''
    AND NOT EXISTS(SELECT 1 FROM public.google_calendar_sync_outbox b WHERE b.task_id=t.id AND b.intent='UPSERT' AND b.status IN ('PENDING','PROCESSING','FAILED'));
   END IF;
  END IF;
 END LOOP;
 PERFORM set_config('app.series_refresh',COALESCE(v_old,''),true);
 RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION private.materialize_event_series(uuid,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.ensure_event_occurrences(p_user_id uuid,p_from timestamptz,p_to timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r record; n integer:=0;
BEGIN
 IF auth.uid() IS DISTINCT FROM p_user_id AND COALESCE(auth.role(),'')<>'service_role' THEN RAISE EXCEPTION 'Not authorized'; END IF;
 IF p_to<=p_from OR p_to-p_from>interval '370 days' THEN RAISE EXCEPTION 'Invalid occurrence range'; END IF;
 FOR r IN SELECT id FROM public.recurrence_rules WHERE user_id=p_user_id AND paused_at IS NULL ORDER BY id LOOP
  n:=n+private.materialize_event_series(r.id,p_from,p_to);
 END LOOP;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.ensure_event_occurrences(uuid,timestamptz,timestamptz) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.ensure_event_occurrences(uuid,timestamptz,timestamptz) TO authenticated,service_role;

-- A bounded cache for reminders/accountability, independent of anyone opening the app.
CREATE FUNCTION private.prepare_event_occurrences() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r record; n integer:=0;
BEGIN
 FOR r IN SELECT id FROM public.recurrence_rules WHERE paused_at IS NULL ORDER BY id LOOP
  n:=n+private.materialize_event_series(r.id,now()-interval '1 day',now()+interval '30 days');
 END LOOP;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION private.prepare_event_occurrences() FROM PUBLIC,anon,authenticated;
SELECT cron.schedule('prepare-event-accountability','*/5 * * * *','SELECT private.prepare_event_occurrences()');

CREATE FUNCTION private.pause_materialized_occurrences() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_old text:=current_setting('app.series_refresh',true);
BEGIN
 IF NEW.paused_at IS NOT DISTINCT FROM OLD.paused_at THEN RETURN NEW; END IF;
 PERFORM set_config('app.series_refresh','on',true);
 IF NEW.paused_at IS NOT NULL THEN
  UPDATE public.tasks SET status='DELETED',recurrence_paused=true WHERE recurrence_rule_id=NEW.id AND status='ACTIVE' AND event_start_at>now() AND NOT COALESCE(has_proof,false) AND postponed_at IS NULL;
 ELSE
  UPDATE public.tasks SET status='ACTIVE',recurrence_paused=false WHERE recurrence_rule_id=NEW.id AND recurrence_paused AND event_start_at>now() AND deadline>now();
 END IF;
 PERFORM set_config('app.series_refresh',COALESCE(v_old,''),true);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.pause_materialized_occurrences() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER series_pause_occurrences AFTER UPDATE OF paused_at ON public.recurrence_rules FOR EACH ROW EXECUTE FUNCTION private.pause_materialized_occurrences();

CREATE FUNCTION public.edit_event_series(p_task_id uuid,p_scope text,p_operation text,p_start timestamptz DEFAULT NULL,p_end timestamptz DEFAULT NULL,p_title text DEFAULT NULL,p_color text DEFAULT NULL,p_set_color boolean DEFAULT false)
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
  PERFORM private.materialize_event_series(r.id,least(now(),p_start)-interval '370 days',greatest(now()+interval '90 days',p_end,(SELECT max(event_end_at) FROM public.tasks WHERE recurrence_rule_id=r.id))+interval '370 days');
  PERFORM set_config('app.series_refresh',COALESCE(v_old,''),true);
 END IF;
END $$;
REVOKE ALL ON FUNCTION public.edit_event_series(uuid,text,text,timestamptz,timestamptz,text,text,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.edit_event_series(uuid,text,text,timestamptz,timestamptz,text,text,boolean) TO authenticated;

COMMENT ON COLUMN public.recurrence_rules.last_generated_date IS 'Legacy compatibility only. Occurrence generation uses immutable identity_start_at.';

CREATE FUNCTION private.validate_event_series() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE v_cutoff timestamptz; v_tz text:=COALESCE(NULLIF(NEW.timezone,''),'UTC');
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=v_tz) THEN RAISE EXCEPTION 'Invalid series timezone'; END IF;
 IF NEW.rule_config->>'frequency' NOT IN ('DAILY','WEEKLY','MONTHLY','YEARLY','WEEKDAYS','CUSTOM') OR COALESCE((NEW.rule_config->>'interval')::integer,1) NOT BETWEEN 1 AND 366 THEN RAISE EXCEPTION 'Invalid recurrence interval'; END IF;
 IF NEW.rule_config->>'time_of_day' !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN RAISE EXCEPTION 'Invalid recurrence time'; END IF;
 IF NEW.rule_config ? 'count' AND (NEW.rule_config->>'count')::integer NOT BETWEEN 1 AND 10000 THEN RAISE EXCEPTION 'Invalid occurrence count'; END IF;
 IF NEW.rule_config ? 'until' THEN PERFORM (NEW.rule_config->>'until')::date; END IF;
 IF NEW.rule_config ? 'days_of_week' THEN
  IF jsonb_typeof(NEW.rule_config->'days_of_week')<>'array' THEN RAISE EXCEPTION 'Invalid recurrence weekdays'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements_text(NEW.rule_config->'days_of_week') x WHERE x.value::integer NOT BETWEEN 0 AND 6) THEN RAISE EXCEPTION 'Invalid recurrence weekday'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD.identity_start_at IS NOT NULL AND NEW.timezone IS DISTINCT FROM OLD.timezone THEN RAISE EXCEPTION 'Series timezone cannot change after creation'; END IF;
 IF TG_OP='UPDATE' AND OLD.identity_start_at IS NOT NULL AND NEW.identity_start_at IS DISTINCT FROM OLD.identity_start_at THEN RAISE EXCEPTION 'Series identity cannot change'; END IF;
 IF TG_OP='UPDATE' AND OLD.series_deadline_at IS NOT NULL AND NEW.rule_config->>'time_of_day' IS DISTINCT FROM OLD.rule_config->>'time_of_day' THEN
  v_cutoff:=(((OLD.series_deadline_at AT TIME ZONE v_tz)::date+CASE WHEN NEW.rule_config->>'time_of_day'='00:00' AND OLD.rule_config->>'time_of_day'<>'00:00' THEN 1 WHEN OLD.rule_config->>'time_of_day'='00:00' AND NEW.rule_config->>'time_of_day'<>'00:00' THEN -1 ELSE 0 END)+(NEW.rule_config->>'time_of_day')::time) AT TIME ZONE v_tz;
  NEW.series_deadline_at:=v_cutoff;
  IF OLD.series_start_at=OLD.series_deadline_at AND OLD.series_end_at=OLD.series_start_at+interval '1 minute' THEN NEW.series_start_at:=v_cutoff;NEW.series_end_at:=v_cutoff+interval '1 minute'; END IF;
 END IF;
 IF NEW.series_start_at IS NOT NULL AND NEW.series_end_at<NEW.series_start_at+interval '1 minute' THEN RAISE EXCEPTION 'An event must last at least one minute'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.validate_event_series() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER validate_event_series BEFORE INSERT OR UPDATE OF rule_config,timezone,identity_start_at,series_start_at,series_end_at,series_deadline_at ON public.recurrence_rules FOR EACH ROW EXECUTE FUNCTION private.validate_event_series();

CREATE FUNCTION public.create_calendar_series(p_title text,p_description text,p_voucher_id uuid,p_failure_cost_cents integer,p_requires_proof boolean,p_start timestamptz,p_end timestamptz,p_deadline timestamptz,p_repeat jsonb,p_subtasks jsonb DEFAULT '[]')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_rule uuid; v_task uuid; v_timezone text:=p_repeat->>'timezone'; v_currency text;
BEGIN
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
 IF length(btrim(p_title)) NOT BETWEEN 1 AND 500 OR p_start IS NULL OR p_end IS NULL OR p_deadline IS NULL OR p_end<p_start+interval '1 minute' OR p_end>p_deadline OR p_deadline<=now() THEN RAISE EXCEPTION 'Invalid event title, times or deadline'; END IF;
 IF p_voucher_id<>auth.uid() AND NOT EXISTS(SELECT 1 FROM public.friendships WHERE user_id=auth.uid() AND friend_id=p_voucher_id) THEN RAISE EXCEPTION 'Choose yourself or a friend as voucher'; END IF;
 SELECT currency INTO v_currency FROM public.profiles WHERE id=auth.uid();
 IF NOT (p_failure_cost_cents BETWEEN (CASE WHEN v_currency='INR' THEN 1000 ELSE 25 END) AND (CASE WHEN v_currency='INR' THEN 100000 ELSE 10000 END)) THEN RAISE EXCEPTION 'Invalid failure cost'; END IF;
 IF p_failure_cost_cents % (CASE WHEN v_currency='INR' THEN 1000 ELSE 25 END)<>0 THEN RAISE EXCEPTION 'Invalid failure cost increment'; END IF;
 IF p_voucher_id='11111111-1111-1111-1111-111111111111' THEN p_requires_proof:=true; END IF;
 IF jsonb_typeof(p_subtasks)<>'array' OR jsonb_array_length(p_subtasks)>20 OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p_subtasks) s WHERE length(btrim(s.value)) NOT BETWEEN 1 AND 500) THEN RAISE EXCEPTION 'Invalid subtasks'; END IF;
 INSERT INTO public.recurrence_rules(user_id,voucher_id,title,description,failure_cost_cents,requires_proof,rule_config,timezone,identity_start_at,series_start_at,series_end_at,series_deadline_at,subtask_titles)
 VALUES(auth.uid(),p_voucher_id,btrim(p_title),p_description,p_failure_cost_cents,p_requires_proof,
  jsonb_strip_nulls(jsonb_build_object('frequency',p_repeat->>'frequency','interval',COALESCE((p_repeat->>'interval')::integer,1),'days_of_week',p_repeat->'days_of_week','count',p_repeat->'count','until',p_repeat->>'until','time_of_day',to_char(p_deadline AT TIME ZONE v_timezone,'HH24:MI'))),v_timezone,p_start,p_start,p_end,p_deadline,p_subtasks) RETURNING id INTO v_rule;
 PERFORM private.materialize_event_series(v_rule,p_start-interval '1 minute',p_start+interval '90 days');
 SELECT id INTO v_task FROM public.tasks WHERE recurrence_rule_id=v_rule AND recurrence_original_start_at=p_start;
 IF v_task IS NULL THEN RAISE EXCEPTION 'The first event date must match its repetition pattern'; END IF;
 RETURN v_task;
END $$;
REVOKE ALL ON FUNCTION public.create_calendar_series(text,text,uuid,integer,boolean,timestamptz,timestamptz,timestamptz,jsonb,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.create_calendar_series(text,text,uuid,integer,boolean,timestamptz,timestamptz,timestamptz,jsonb,jsonb) TO authenticated;

-- Virtual preview attachment is obsolete: every selectable occurrence has a durable ID.
DROP TRIGGER IF EXISTS tasks_attach_ghost_time_blocks ON public.tasks;
DROP FUNCTION IF EXISTS private.attach_ghost_time_blocks_on_task_insert();
