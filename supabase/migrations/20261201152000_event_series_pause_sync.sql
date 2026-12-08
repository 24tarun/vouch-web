-- Paused/cancelled future events must also disappear from connected calendars.
CREATE OR REPLACE FUNCTION private.pause_materialized_occurrences() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_old text:=current_setting('app.series_refresh',true);
BEGIN
 IF NEW.paused_at IS NOT DISTINCT FROM OLD.paused_at THEN RETURN NEW; END IF;
 PERFORM set_config('app.series_refresh','on',true);
 IF NEW.paused_at IS NOT NULL THEN
  UPDATE public.tasks SET status='DELETED',recurrence_paused=true WHERE recurrence_rule_id=NEW.id AND status='ACTIVE' AND event_start_at>now() AND NOT COALESCE(has_proof,false) AND postponed_at IS NULL;
 ELSE
  UPDATE public.tasks SET status='ACTIVE',recurrence_paused=false WHERE recurrence_rule_id=NEW.id AND recurrence_paused AND event_start_at>now() AND deadline>now() AND (NEW.series_until IS NULL OR recurrence_original_start_at<NEW.series_until);
 END IF;
 INSERT INTO public.google_calendar_sync_outbox(user_id,task_id,intent,status,next_attempt_at)
 SELECT t.user_id,t.id,'UPSERT','PENDING',now() FROM public.tasks t JOIN public.google_calendar_connections c ON c.user_id=t.user_id
 WHERE t.recurrence_rule_id=NEW.id AND t.google_sync_for_task AND t.event_start_at>now() AND (t.recurrence_paused OR t.status='ACTIVE')
 AND c.sync_app_to_google_enabled AND c.encrypted_refresh_token IS NOT NULL AND COALESCE(c.selected_calendar_id,'')<>''
 AND NOT EXISTS(SELECT 1 FROM public.google_calendar_sync_outbox b WHERE b.task_id=t.id AND b.intent='UPSERT' AND b.status IN ('PENDING','PROCESSING','FAILED'));
 PERFORM set_config('app.series_refresh',COALESCE(v_old,''),true);
 RETURN NEW;
END $$;
