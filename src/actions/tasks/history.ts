"use server";

import { createClient } from "@/lib/supabase/server";
import type { Task } from "@/lib/types";

export async function getTaskHistory(cursor?: { updated_at: string; id: string }) {
    const client = await createClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) throw new Error("Not authenticated");
    let query = client.from('tasks').select('*').eq('user_id', user.id).not('status', 'in', '(ACTIVE,POSTPONED,DELETED)').order('updated_at', { ascending: false }).order('id', { ascending: false }).limit(20);
    if (cursor) {
        if (!Number.isFinite(Date.parse(cursor.updated_at)) || !/^[a-f0-9-]{36}$/i.test(cursor.id)) throw new Error('Invalid history cursor.');
        query = query.or(`updated_at.lt.${new Date(cursor.updated_at).toISOString()},and(updated_at.eq.${new Date(cursor.updated_at).toISOString()},id.lt.${cursor.id})`);
    }
    const result = await query;
    if (result.error) throw new Error(result.error.message);
    const tasks = (result.data || []) as Task[];
    const last = tasks.at(-1);
    return { tasks, hasMore: tasks.length === 20, cursor: last ? { updated_at: last.updated_at, id: last.id } : null };
}
