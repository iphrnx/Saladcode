import type { admin } from './db.ts';

/** Orders and POS show the persisted ordinal only once a group has company. */
export async function readWorkspaceDinerNumbers(db: ReturnType<typeof admin>, tenantId: string, tableIds: string[]) {
  const ordinals: { id: string; diner_group: string; diner_ordinal: number }[] = [];
  const groups = new Set<string>();
  for (let batch = 0; batch < tableIds.length; batch += 80) {
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await db.from('table_sessions')
        .select('id,diner_group,diner_ordinal')
        .eq('tenant_id', tenantId).in('table_id', tableIds.slice(batch, batch + 80))
        .not('diner_group', 'is', null).order('id').range(offset, offset + 499);
      if (error) throw error;
      for (const row of data ?? []) {
        ordinals.push(row);
        if (row.diner_ordinal > 1) groups.add(row.diner_group);
      }
      if ((data?.length ?? 0) < 500) break;
    }
  }
  return Object.fromEntries(ordinals.map(row => [row.id, groups.has(row.diner_group) ? row.diner_ordinal : null]));
}
