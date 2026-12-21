/** Session-scoped endpoint handle table. */
import { EndpointError } from './types.js';

export type HandleFamily = 'http-server' | 'http-request' | 'http-response' | 'net-server' | 'net-connection';

export interface HandleRecord {
  family: HandleFamily;
  adapterId?: string;
  [key: string]: any;
}

const FAMILY_PREFIX: Record<HandleFamily, string> = {
  'http-server': 'hs',
  'http-request': 'hq',
  'http-response': 'hr',
  'net-server': 'ns',
  'net-connection': 'nc',
};

export class EndpointHandleTable {
  private nextId = 1;
  private records = new Map<string, HandleRecord>();
  private byAdapter = new Map<string, string>();

  get size(): number {
    return this.records.size;
  }

  allocate(family: HandleFamily, record: HandleRecord): string {
    const handle = `${FAMILY_PREFIX[family]}${this.nextId++}`;
    this.records.set(handle, { ...record, family });
    if (record.adapterId) this.byAdapter.set(`${family}:${record.adapterId}`, handle);
    return handle;
  }

  get(handle: unknown, expected?: HandleFamily): HandleRecord {
    const key = String(handle ?? '');
    const record = this.records.get(key);
    if (!record) throw new EndpointError('invalid', 'The endpoint handle is not open in this session');
    if (expected && record.family !== expected)
      throw new EndpointError('invalid', `The handle is a ${record.family}, not a ${expected}`);
    return record;
  }

  remove(handle: string): HandleRecord | null {
    const record = this.records.get(handle);
    if (!record) return null;
    this.records.delete(handle);
    if (record.adapterId) {
      const key = `${record.family}:${record.adapterId}`;
      if (this.byAdapter.get(key) === handle) this.byAdapter.delete(key);
    }
    return record;
  }

  findByAdapterId(family: HandleFamily, adapterId: string): string | null {
    return this.byAdapter.get(`${family}:${adapterId}`) ?? null;
  }

  entries(): Array<[string, HandleRecord]> {
    return [...this.records.entries()];
  }

  clear(): Array<[string, HandleRecord]> {
    const all = [...this.records.entries()];
    this.records.clear();
    this.byAdapter.clear();
    return all;
  }
}
