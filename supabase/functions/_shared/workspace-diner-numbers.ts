import type { admin } from './db.ts';

type Session = { id: string; status: string; created_at: string; ended_at: string | null; updated_at: string };

/** Preserve each ordinal until the table becomes empty, including ended visits. */
export function dinerNumbers(sessions: Session[]) {
  const numbers: Record<string, number | null> = {};
  let cohort: Session[] = [];
  let occupiedUntil = -Infinity;
  const flush = () => {
    cohort.forEach(({ id }, i) => { numbers[id] = cohort.length > 1 ? i + 1 : null; });
    cohort = [];
    occupiedUntil = -Infinity;
  };
  for (const session of [...sessions].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))) {
    if (!['ACTIVE', 'ENDED', 'ABANDONED'].includes(session.status)) continue;
    const started = Date.parse(session.created_at);
    if (started >= occupiedUntil) flush();
    cohort.push(session);
    occupiedUntil = Math.max(occupiedUntil, session.status === 'ACTIVE' ? Infinity : Date.parse(session.ended_at ?? session.updated_at));
  }
  flush();
  return numbers;
}

/** Use persisted history, not the staff workspace's rolling seven-day window. */
export async function readWorkspaceDinerNumbers(db: ReturnType<typeof admin>, tenantId: string, tableIds: string[]) {
  const byTable = new Map<string, Session[]>();
  for (let batch = 0; batch < tableIds.length; batch += 80) {
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await db.from('table_sessions')
        .select('id,table_id,status,created_at,ended_at,updated_at')
        .eq('tenant_id', tenantId).in('table_id', tableIds.slice(batch, batch + 80))
        .in('status', ['ACTIVE', 'ENDED', 'ABANDONED']).order('id').range(offset, offset + 499);
      if (error) throw error;
      for (const row of data ?? []) {
        const sessions = byTable.get(row.table_id) ?? [];
        sessions.push(row);
        byTable.set(row.table_id, sessions);
      }
      if ((data?.length ?? 0) < 500) break;
    }
  }
  const result: Record<string, number | null> = {};
  for (const sessions of byTable.values()) Object.assign(result, dinerNumbers(sessions));
  return result;
}
