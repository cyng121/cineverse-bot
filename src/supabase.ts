// Minimal Supabase REST client (service role). No dependencies.

/** Works with both key types: legacy service_role (a JWT) and the newer sb_secret_... key. */
export function authHeaders(key: string): Record<string, string> {
  return key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}
export class Db {
  constructor(private url: string, private key: string) {}

  private headers(extra: Record<string, string> = {}) {
    return { ...authHeaders(this.key), 'Content-Type': 'application/json', ...extra };
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    const res = await fetch(`${this.url}/rest/v1/${path}`, init);
    if (!res.ok) throw new Error(`Supabase ${res.status} on ${path.split('?')[0]}: ${(await res.text()).slice(0, 200)}`);
    return res;
  }

  async select<T = any>(table: string, query = ''): Promise<T[]> {
    const res = await this.call(`${table}?${query}`, { headers: this.headers() });
    return (await res.json()) as T[];
  }

  async count(table: string, query = ''): Promise<number> {
    const res = await this.call(`${table}?select=*${query ? '&' + query : ''}`, {
      headers: this.headers({ Prefer: 'count=exact', Range: '0-0' }),
    });
    const m = (res.headers.get('content-range') ?? '').match(/\/(\d+)$/);
    return m ? Number(m[1]) : 0;
  }

  /** Insert rows. With onConflict, duplicates are skipped and only NEW rows are returned. */
  async insert<T = any>(table: string, rows: object | object[], onConflict?: string): Promise<T[]> {
    const q = onConflict ? `?on_conflict=${onConflict}` : '';
    const prefer = onConflict ? 'resolution=ignore-duplicates,return=representation' : 'return=representation';
    const res = await this.call(`${table}${q}`, {
      method: 'POST',
      headers: this.headers({ Prefer: prefer }),
      body: JSON.stringify(rows),
    });
    return (await res.json()) as T[];
  }

  async upsert(table: string, rows: object | object[], onConflict: string): Promise<void> {
    await this.call(`${table}?on_conflict=${onConflict}`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(rows),
    });
  }

  async update<T = any>(table: string, query: string, patch: object): Promise<T[]> {
    const res = await this.call(`${table}?${query}`, {
      method: 'PATCH',
      headers: this.headers({ Prefer: 'return=representation' }),
      body: JSON.stringify(patch),
    });
    return (await res.json()) as T[];
  }

  async remove<T = any>(table: string, query: string): Promise<T[]> {
    const res = await this.call(`${table}?${query}`, {
      method: 'DELETE',
      headers: this.headers({ Prefer: 'return=representation' }),
    });
    return (await res.json()) as T[];
  }

  async getState<T = any>(key: string): Promise<T | null> {
    const rows = await this.select<{ value: T }>('bot_state', `key=eq.${encodeURIComponent(key)}&select=value`);
    return rows[0]?.value ?? null;
  }

  async setState(key: string, value: unknown): Promise<void> {
    await this.upsert('bot_state', { key, value, updated_at: new Date().toISOString() }, 'key');
  }

  async audit(actor: string, action: string, details: object = {}): Promise<void> {
    try {
      await this.insert('bot_audit_log', { actor, action, details });
    } catch (e) {
      console.error('audit failed', e);
    }
  }
}
