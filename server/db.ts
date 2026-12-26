/* Standalone database layer.
   The app logic (actions.ts) was written against a small typed table
   API (select / insert / update / delete with eq/and/gt/lt/desc).
   This file provides that exact API on top of ONE Supabase table,
   `ib_store` (collection, row_key, data jsonb), reached through the
   Supabase REST API with the service key from hosting env vars.
   The service key never reaches the browser.
   If Supabase env vars are missing, an in-memory store is used so the
   site still opens for a first look — data then resets on restart,
   and /api/health says so plainly. */

export interface Column {
  table: string;
  field: string;
  columnName: string;
  mode?: string;
  defaultValue?: unknown;
  defaultFn?: () => unknown;
  _builder: true;
  primaryKey(): Column;
  notNull(): Column;
  unique(): Column;
  default(v: unknown): Column;
  $defaultFn(fn: () => unknown): Column;
}

function columnBuilder(columnName: string, mode?: string): Column {
  const col: Column = { table: "", field: "", columnName, mode, _builder: true } as Column;
  const self = col as unknown as Record<string, unknown>;
  self.primaryKey = () => col;
  self.notNull = () => col;
  self.unique = () => col;
  self.default = (v: unknown) => { col.defaultValue = v; return col; };
  self.$defaultFn = (fn: () => unknown) => { col.defaultFn = fn; return col; };
  return col;
}

export function text(columnName: string, _opts?: unknown): Column {
  return columnBuilder(columnName);
}
export function integer(columnName: string, opts?: { mode?: string }): Column {
  return columnBuilder(columnName, opts?.mode);
}
export function primaryKey(_opts: unknown): unknown {
  return {};
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Table = { __table: string; __columns: Record<string, Column> } & Record<string, any>;

export function sqliteTable(
  name: string,
  columns: Record<string, Column>,
  _extra?: (t: Table) => unknown,
): Table {
  const table: Table = { __table: name, __columns: columns };
  for (const [field, col] of Object.entries(columns)) {
    col.table = name;
    col.field = field;
    table[field] = col;
  }
  return table;
}

/* ---------- predicates ---------- */
export interface Pred { type: "eq" | "gt" | "lt" | "and"; field?: string; value?: unknown; parts?: Pred[] }
export const eq = (col: Column, value: unknown): Pred => ({ type: "eq", field: col.field, value });
export const gt = (col: Column, value: unknown): Pred => ({ type: "gt", field: col.field, value });
export const lt = (col: Column, value: unknown): Pred => ({ type: "lt", field: col.field, value });
export const and = (...parts: (Pred | undefined)[]): Pred => ({
  type: "and", parts: parts.filter((p): p is Pred => !!p),
});
export interface Order { field: string; dir: 1 | -1 }
export const desc = (col: Column): Order => ({ field: col.field, dir: -1 });

const toMs = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);

function matches(row: Record<string, unknown>, pred?: Pred): boolean {
  if (!pred) return true;
  if (pred.type === "and") return (pred.parts ?? []).every((p) => matches(row, p));
  const a = toMs(row[pred.field ?? ""]);
  const b = toMs(pred.value);
  if (pred.type === "eq") return a === b;
  if (pred.type === "gt") return typeof a === "number" && typeof b === "number" && a > b;
  if (pred.type === "lt") return typeof a === "number" && typeof b === "number" && a < b;
  return true;
}

/* Primary-key fields per table, used to build the row_key. */
const KEY_FIELDS: Record<string, string[]> = {
  projects: ["id"],
  plan_reads: ["id"],
  pilot_sessions: ["tokenHash"],
  pilot_projects: ["userId", "id"],
  login_attempts: ["id"],
  demo_accounts: ["id"],
  meshes: ["id"],
  render_settings: ["id"],
  render_jobs: ["id"],
};

function rowKey(table: Table, row: Record<string, unknown>): string {
  const fields = KEY_FIELDS[table.__table] ?? ["id"];
  return fields.map((f) => String(row[f] ?? "")).join(":");
}

/* If the predicate pins the full primary key, fetch one row only. */
function keyFromPred(table: Table, pred?: Pred): string | null {
  if (!pred) return null;
  const parts = pred.type === "and" ? (pred.parts ?? []) : [pred];
  const fields = KEY_FIELDS[table.__table] ?? ["id"];
  const values: Record<string, unknown> = {};
  for (const p of parts) {
    if (p.type === "eq" && p.field) values[p.field] = p.value;
  }
  if (!fields.every((f) => values[f] !== undefined)) return null;
  return fields.map((f) => String(values[f])).join(":");
}

/* ---------- row (de)serialisation ---------- */
function serialize(table: Table, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of Object.keys(table.__columns)) {
    const v = row[field];
    out[field] = v instanceof Date ? v.getTime() : v === undefined ? null : v;
  }
  return out;
}
function deserialize(table: Table, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, col] of Object.entries(table.__columns)) {
    const v = data[field];
    out[field] = col.mode === "timestamp_ms" && typeof v === "number" ? new Date(v) : v ?? null;
  }
  return out;
}
function withDefaults(table: Table, values: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [field, col] of Object.entries(table.__columns)) {
    if (values[field] !== undefined) row[field] = values[field];
    else if (col.defaultFn) row[field] = col.defaultFn();
    else if (col.defaultValue !== undefined) row[field] = col.defaultValue;
    else row[field] = null;
  }
  return row;
}

/* ---------- storage backends ---------- */
export function dbMode(): "supabase" | "memory" {
  return process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY ? "supabase" : "memory";
}

const memory = new Map<string, Map<string, Record<string, unknown>>>();
function memCollection(name: string): Map<string, Record<string, unknown>> {
  let c = memory.get(name);
  if (!c) { c = new Map(); memory.set(name, c); }
  return c;
}

async function supa(path: string, init?: RequestInit): Promise<unknown> {
  const base = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_KEY ?? "";
  const res = await fetch(`${base}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `Database error (${res.status}). Check SUPABASE_URL / SUPABASE_SERVICE_KEY and that supabase-schema.sql was run. ${text.slice(0, 200)}`,
    );
  }
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}

async function fetchRows(
  table: Table,
  onlyKey: string | null,
): Promise<{ key: string; data: Record<string, unknown> }[]> {
  if (dbMode() === "memory") {
    const c = memCollection(table.__table);
    if (onlyKey !== null) {
      const data = c.get(onlyKey);
      return data ? [{ key: onlyKey, data }] : [];
    }
    return [...c.entries()].map(([key, data]) => ({ key, data }));
  }
  const filter = onlyKey !== null
    ? `collection=eq.${encodeURIComponent(table.__table)}&row_key=eq.${encodeURIComponent(onlyKey)}`
    : `collection=eq.${encodeURIComponent(table.__table)}`;
  const rows = (await supa(`ib_store?${filter}&select=row_key,data`)) as
    { row_key: string; data: Record<string, unknown> }[] | null;
  return (rows ?? []).map((r) => ({ key: r.row_key, data: r.data }));
}

async function upsertRows(
  table: Table,
  rows: { key: string; data: Record<string, unknown> }[],
): Promise<void> {
  if (!rows.length) return;
  if (dbMode() === "memory") {
    const c = memCollection(table.__table);
    for (const r of rows) c.set(r.key, r.data);
    return;
  }
  await supa("ib_store?on_conflict=collection,row_key", {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows.map((r) => ({
      collection: table.__table, row_key: r.key, data: r.data,
      updated_at: new Date().toISOString(),
    }))),
  });
}

async function deleteKeys(table: Table, keys: string[]): Promise<void> {
  if (!keys.length) return;
  if (dbMode() === "memory") {
    const c = memCollection(table.__table);
    for (const k of keys) c.delete(k);
    return;
  }
  for (const k of keys) {
    await supa(
      `ib_store?collection=eq.${encodeURIComponent(table.__table)}&row_key=eq.${encodeURIComponent(k)}`,
      { method: "DELETE", headers: { prefer: "return=minimal" } },
    );
  }
}

/* ---------- query builders (thenable, like the originals) ---------- */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
class SelectQuery implements PromiseLike<any[]> {
  private pred?: Pred;
  private order?: Order;
  private limitN?: number;
  constructor(private table: Table, private fields?: Record<string, Column>) {}
  where(pred: Pred): this { this.pred = pred; return this; }
  orderBy(order: Order | Column): this {
    this.order = (order as Order).dir ? (order as Order) : { field: (order as Column).field, dir: 1 };
    return this;
  }
  limit(n: number): this { this.limitN = n; return this; }
  private async run(): Promise<any[]> {
    const raw = await fetchRows(this.table, keyFromPred(this.table, this.pred));
    let rows = raw.map((r) => deserialize(this.table, r.data)).filter((r) => matches(r, this.pred));
    if (this.order) {
      const { field, dir } = this.order;
      rows.sort((a, b) => {
        const av = toMs(a[field]), bv = toMs(b[field]);
        if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
        return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
      });
    }
    if (this.limitN !== undefined) rows = rows.slice(0, this.limitN);
    if (this.fields) {
      const fields = this.fields;
      rows = rows.map((r) => {
        const out: Record<string, unknown> = {};
        for (const f of Object.keys(fields)) out[f] = r[f];
        return out;
      });
    }
    return rows;
  }
  then<TResult1 = any[], TResult2 = never>(
    onfulfilled?: ((value: any[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.run().then(onfulfilled, onrejected);
  }
}

class WriteQuery implements PromiseLike<void> {
  constructor(private fn: () => Promise<void>) {}
  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.fn().then(onfulfilled, onrejected);
  }
}

export interface Db {
  select(fields?: Record<string, Column>): { from(table: Table): SelectQuery };
  insert(table: Table): { values(values: Record<string, unknown>): WriteQuery };
  update(table: Table): {
    set(values: Record<string, unknown>): WriteQuery & { where(pred: Pred): WriteQuery };
  };
  delete(table: Table): { where(pred: Pred): WriteQuery };
}

export function createDb(): Db {
  return {
    select(fields) {
      return { from: (table) => new SelectQuery(table, fields) };
    },
    insert(table) {
      return {
        values: (values) => new WriteQuery(async () => {
          const row = withDefaults(table, values);
          await upsertRows(table, [{ key: rowKey(table, row), data: serialize(table, row) }]);
        }),
      };
    },
    update(table) {
      return {
        set: (values) => {
          const run = async (pred?: Pred) => {
            const raw = await fetchRows(table, keyFromPred(table, pred));
            const changed: { key: string; data: Record<string, unknown> }[] = [];
            for (const r of raw) {
              const row = deserialize(table, r.data);
              if (!matches(row, pred)) continue;
              const merged = { ...row, ...values };
              changed.push({ key: r.key, data: serialize(table, merged) });
            }
            await upsertRows(table, changed);
          };
          const q = new WriteQuery(() => run()) as WriteQuery & { where(pred: Pred): WriteQuery };
          q.where = (pred: Pred) => new WriteQuery(() => run(pred));
          return q;
        },
      };
    },
    delete(table) {
      return {
        where: (pred) => new WriteQuery(async () => {
          const raw = await fetchRows(table, keyFromPred(table, pred));
          const keys = raw
            .filter((r) => matches(deserialize(table, r.data), pred))
            .map((r) => r.key);
          await deleteKeys(table, keys);
        }),
      };
    },
  };
}
