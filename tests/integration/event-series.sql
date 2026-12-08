-- Run inside a transaction and roll back; requires a database owner test connection.
DO $$
DECLARE u uuid; first_id uuid; r uuid; ids uuid[]; starts timestamptz[]; n integer;
 base timestamptz:=((now() AT TIME ZONE 'Europe/Berlin')::date+10+time '09:00') AT TIME ZONE 'Europe/Berlin';
BEGIN
 SELECT id INTO u FROM public.profiles WHERE currency='EUR' LIMIT 1;
 IF u IS NULL THEN RAISE EXCEPTION 'A EUR fixture profile is required'; END IF;
 PERFORM set_config('request.jwt.claim.sub',u::text,true);
 PERFORM set_config('request.jwt.claim.role','authenticated',true);
 first_id:=public.create_calendar_series('Recurrence regression',NULL,u,100,false,base,base+interval '1 hour',base+interval '12 hours','{"frequency":"DAILY","interval":1,"timezone":"Europe/Berlin","count":4}','["First step","Second step"]');
 SELECT recurrence_rule_id INTO r FROM public.tasks WHERE id=first_id;
 SELECT array_agg(id ORDER BY recurrence_original_start_at),array_agg(event_start_at ORDER BY recurrence_original_start_at) INTO ids,starts FROM public.tasks WHERE recurrence_rule_id=r;
 IF cardinality(ids)<>4 THEN RAISE EXCEPTION 'Future occurrences must appear immediately'; END IF;
 IF (SELECT count(*) FROM public.task_subtasks WHERE parent_task_id=ANY(ids))<>8 THEN RAISE EXCEPTION 'Subtasks missing'; END IF;
 PERFORM private.materialize_event_series(r,base,base+interval '60 days');
 IF (SELECT count(*) FROM public.tasks WHERE recurrence_rule_id=r)<>4 THEN RAISE EXCEPTION 'Retry duplicated occurrences'; END IF;
 PERFORM public.edit_event_series(ids[2],'this','update',starts[2]+interval '1 hour',starts[2]+interval '2 hours','Exception');
 PERFORM public.edit_event_series(ids[3],'following','update',starts[3]+interval '2 hours',starts[3]+interval '3 hours','Following');
 IF (SELECT title FROM public.tasks WHERE id=ids[1])<>'Recurrence regression' OR (SELECT title FROM public.tasks WHERE id=ids[4])<>'Following' THEN RAISE EXCEPTION 'Following scope incorrect'; END IF;
 PERFORM public.edit_event_series(ids[1],'all','update',starts[1]+interval '3 hours',starts[1]+interval '4 hours','All');
 IF (SELECT title FROM public.tasks WHERE id=ids[2])<>'Exception' OR (SELECT title FROM public.tasks WHERE id=ids[4])<>'All' THEN RAISE EXCEPTION 'All scope must preserve individual exceptions'; END IF;
 PERFORM public.edit_event_series(ids[4],'this','cancel');
 UPDATE public.recurrence_rules SET paused_at=now() WHERE id=r;
 UPDATE public.recurrence_rules SET paused_at=NULL WHERE id=r;
 PERFORM private.materialize_event_series(r,base,base+interval '60 days');
 IF (SELECT status FROM public.tasks WHERE id=ids[4])<>'DELETED' OR (SELECT status FROM public.tasks WHERE id=ids[2])<>'ACTIVE' THEN RAISE EXCEPTION 'Pause/resume resurrected cancellation or lost exception'; END IF;
 IF (SELECT array_agg(id ORDER BY recurrence_original_start_at) FROM public.tasks WHERE recurrence_rule_id=r)<>ids THEN RAISE EXCEPTION 'Occurrence IDs changed'; END IF;
 -- Month-end dates skip shorter months, rather than drifting into the next month.
 UPDATE public.recurrence_rules SET rule_config='{"frequency":"MONTHLY","interval":1,"time_of_day":"21:00","count":3}' WHERE id=r;
 SELECT count(*) INTO n FROM private.expand_event_series(r,base,base+interval '370 days');
 IF n<>3 THEN RAISE EXCEPTION 'COUNT boundary incorrect'; END IF;
 -- Preserve local wall-clock time across daylight saving changes.
 first_id:=public.create_calendar_series('DST regression',NULL,u,100,false,'2027-03-26 09:00 Europe/Berlin','2027-03-26 10:00 Europe/Berlin','2027-03-26 21:00 Europe/Berlin','{"frequency":"DAILY","timezone":"Europe/Berlin","count":4}','[]');
 SELECT recurrence_rule_id INTO r FROM public.tasks WHERE id=first_id;
 IF (SELECT count(*) FROM public.tasks WHERE recurrence_rule_id=r AND (event_start_at AT TIME ZONE 'Europe/Berlin')::time=time '09:00')<>4 THEN RAISE EXCEPTION 'DST shifted local time'; END IF;
 IF (SELECT extract(epoch FROM max(event_start_at)-min(event_start_at))/3600 FROM public.tasks WHERE recurrence_rule_id=r)<>71 THEN RAISE EXCEPTION 'DST did not adjust UTC offset'; END IF;
 first_id:=public.create_calendar_series('Month end regression',NULL,u,100,false,'2027-01-31 09:00 Europe/Berlin','2027-01-31 10:00 Europe/Berlin','2027-01-31 21:00 Europe/Berlin','{"frequency":"MONTHLY","timezone":"Europe/Berlin","count":3}','[]');
 SELECT recurrence_rule_id INTO r FROM public.tasks WHERE id=first_id;
 PERFORM private.materialize_event_series(r,'2027-01-01','2027-06-01');
 IF (SELECT array_agg(extract(month FROM event_start_at AT TIME ZONE 'Europe/Berlin')::int ORDER BY event_start_at) FROM public.tasks WHERE recurrence_rule_id=r)<>ARRAY[1,3,5] THEN RAISE EXCEPTION 'Month end recurrence drifted'; END IF;
 first_id:=public.create_calendar_series('Until regression',NULL,u,100,false,base,base+interval '1 hour',base+interval '12 hours',jsonb_build_object('frequency','DAILY','timezone','Europe/Berlin','until',((base AT TIME ZONE 'Europe/Berlin')::date+2)::text),'[]');
 SELECT recurrence_rule_id INTO r FROM public.tasks WHERE id=first_id;
 IF (SELECT count(*) FROM public.tasks WHERE recurrence_rule_id=r)<>3 THEN RAISE EXCEPTION 'UNTIL must include the last local day'; END IF;
 -- Owner enforcement must hold even for the security-definer viewport function.
 PERFORM set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000001',true);
 BEGIN
  PERFORM public.ensure_event_occurrences(u,base,base+interval '1 day');
  RAISE EXCEPTION 'Owner enforcement failed';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Not authorized' THEN RAISE; END IF; END;
END $$;
