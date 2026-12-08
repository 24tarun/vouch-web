import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureEventOccurrences, validateEventRecurrence } from '../../src/lib/event-series';
import type { SupabaseClient } from '@supabase/supabase-js';

test('repeat validation rejects unsupported patterns, invalid zones and competing end conditions',()=>{
 const repeat={frequency:'WEEKLY' as const,interval:2,timezone:'Europe/Berlin',days_of_week:[1,3]};
 assert.equal(validateEventRecurrence(repeat),null);
 for(const invalid of [{...repeat,interval:0},{...repeat,timezone:'invalid/zone'},{...repeat,days_of_week:[7]},{...repeat,count:0},{...repeat,count:3,until:'2027-01-01'}])assert.ok(validateEventRecurrence(invalid));
});
test('viewport preparation uses authenticated RPC and propagates database errors',async()=>{
 const from=new Date('2027-01-01Z'),to=new Date('2027-02-01Z');
 const db={rpc:async(name:string,args:unknown)=>{assert.equal(name,'ensure_event_occurrences');assert.deepEqual(args,{p_user_id:'owner',p_from:from.toISOString(),p_to:to.toISOString()});return {error:{message:'Not authorized'}};}} as unknown as SupabaseClient;
 assert.equal(await ensureEventOccurrences(db,'owner',from,to),'Not authorized');
});
