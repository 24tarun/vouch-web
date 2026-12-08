"use client";
import { useState } from "react";
import { format } from "date-fns";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import type { SeriesEditScope } from "@/lib/event-series";

export interface EventEditDraft { title: string; startIso: string; endIso: string; scope: SeriesEditScope; operation: "update" | "cancel" }
interface Props { title: string; startMs: number; endMs: number; recurring: boolean; cancel?: boolean; onSave: (draft: EventEditDraft) => Promise<string | null>; onClose: () => void }
export function EventEditorDialog({ title: initialTitle, startMs, endMs, recurring, cancel=false, onSave, onClose }: Props) {
 const [title,setTitle]=useState(initialTitle);
 const [start,setStart]=useState(format(startMs,"yyyy-MM-dd'T'HH:mm"));
 const [end,setEnd]=useState(format(endMs,"yyyy-MM-dd'T'HH:mm"));
 const [scope,setScope]=useState<SeriesEditScope>("this");
 const [saving,setSaving]=useState(false);
 const [error,setError]=useState<string|null>(null);
 return <Dialog open onOpenChange={(open)=>{if(!open&&!saving)onClose();}}><DialogContent className="border-slate-800 bg-slate-900 text-slate-200" showCloseButton={!saving}>
  <DialogHeader><DialogTitle>{cancel?"Cancel repeating event":"Edit event"}</DialogTitle></DialogHeader>
  <form onSubmit={async(event)=>{event.preventDefault();if(saving)return;setSaving(true);setError(null);try{const message=await onSave({title:title.trim(),startIso:new Date(start).toISOString(),endIso:new Date(end).toISOString(),scope,operation:cancel?"cancel":"update"});if(message)setError(message);else onClose();}catch{setError("Could not save this event. Please try again.");}finally{setSaving(false);}}} className="space-y-4">
   {!cancel&&<><label className="block text-xs text-slate-400">Event title<input autoFocus required maxLength={500} disabled={saving} value={title} onChange={(event)=>setTitle(event.target.value)} className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-400"/></label>
   <div className="flex items-center gap-2"><input type="datetime-local" aria-label="Event start" required disabled={saving} value={start} onChange={(event)=>setStart(event.target.value)} className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-2 text-sm [color-scheme:dark]"/><span className="text-slate-500">–</span><input type="datetime-local" aria-label="Event end" required disabled={saving} value={end} onChange={(event)=>setEnd(event.target.value)} className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-2 text-sm [color-scheme:dark]"/></div></>}
   {recurring&&<fieldset className="space-y-2"><legend className="mb-2 text-xs text-slate-400">Apply to</legend>{([["this","This event"],["following","This and following events"],["all","All events"]] as const).map(([value,label])=><label key={value} className="flex items-center gap-2 text-sm"><input type="radio" name="event-scope" value={value} checked={scope===value} disabled={saving} onChange={()=>setScope(value)} className="accent-blue-400"/>{label}</label>)}<p className="pt-1 text-xs text-slate-500">Completed and locked accountability records stay unchanged. Individual exceptions are preserved.</p></fieldset>}
   {error&&<p role="alert" className="text-sm text-red-300">{error}</p>}
   <DialogFooter><button type="button" disabled={saving} onClick={onClose} className="rounded-full px-4 py-2 text-sm text-slate-400 hover:bg-slate-800">Back</button><button type="submit" disabled={saving} className="rounded-full bg-blue-400 px-5 py-2 text-sm font-medium text-slate-950 disabled:opacity-50">{saving?"Saving…":cancel?"Cancel events":"Save"}</button></DialogFooter>
  </form>
 </DialogContent></Dialog>;
}
