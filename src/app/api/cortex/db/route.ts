import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/cortex/db — direct table access for Mark's Cortex.
 *
 * Mitchell, 8 Dec 2026: "make it so he can do whatever the fuck he wants with
 * it." So: any table in the public schema, select / insert / update / upsert /
 * delete, service role (no RLS). The only rails left are mechanical — update
 * and delete must carry a `match` (no table-wide writes by accident) and every
 * write is logged to `cortex_api_log`. Prefer the purpose-built routes when
 * one exists (they carry the CRM's own side effects: job notes, status
 * transitions, notifications); use this for everything they don't cover.
 *
 * Body:
 *   { "op": "select", "table": "quotes", "columns": "id, ref, status", "match": { "ref": "CF-2026-0116" },
 *     "filters": [["ilike", "client_name", "%workspace%"], ["in", "status", ["draft","sent"]], ["gte", "created_at", "2026-11-01"]],
 *     "order": "created_at.desc", "limit": 50 }
 *   { "op": "insert",  "table": "job_updates", "values": { … } | [ … ] }
 *   { "op": "update",  "table": "quote_line_items", "match": { "id": "…" }, "values": { "sell_price": 189 } }
 *   { "op": "upsert",  "table": "…", "values": { … }, "on_conflict": "id" }
 *   { "op": "delete",  "table": "quote_line_items", "match": { "id": "…" } }
 *   { "op": "rpc",     "fn": "some_function", "args": { … } }
 * `match` = equality per column (an array value = IN). `filters` operators:
 * eq, neq, gt, gte, lt, lte, like, ilike, is, in, not.
 * Returns { rows, count }. Writes return the affected rows (select '*').
 */
const OPS = ["select", "insert", "update", "upsert", "delete", "rpc"] as const;
type Op = (typeof OPS)[number];
const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in", "not"] as const;
type FilterOp = (typeof FILTER_OPS)[number];
const IDENT = /^[a-z_][a-z0-9_]*$/i;

type Q = ReturnType<ReturnType<typeof createServiceRoleClient>["from"]>;
// The PostgREST builder's exact type is unwieldy; we only use the filter surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyBuilder = any;

function applyMatch(q: AnyBuilder, match: Record<string, unknown>): AnyBuilder {
  for (const [col, val] of Object.entries(match)) {
    if (!IDENT.test(col)) throw new Error(`bad column "${col}"`);
    q = Array.isArray(val) ? q.in(col, val) : val === null ? q.is(col, null) : q.eq(col, val);
  }
  return q;
}

function applyFilters(q: AnyBuilder, filters: unknown): AnyBuilder {
  if (!Array.isArray(filters)) return q;
  for (const f of filters) {
    if (!Array.isArray(f) || f.length < 3) throw new Error("each filter is [op, column, value]");
    const [op, col, val] = f as [FilterOp, string, unknown];
    if (!FILTER_OPS.includes(op)) throw new Error(`filter op must be one of ${FILTER_OPS.join(", ")}`);
    if (!IDENT.test(col)) throw new Error(`bad column "${col}"`);
    if (op === "in") { if (!Array.isArray(val)) throw new Error("in needs an array"); q = q.in(col, val); }
    else if (op === "not") { const [nop, nval] = Array.isArray(val) ? (val as [string, unknown]) : ["eq", val]; q = q.not(col, nop, nval); }
    else q = q[op](col, val);
  }
  return q;
}

export async function POST(req: NextRequest) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const b = await readJsonBody(req);
  const op = (typeof b.op === "string" ? b.op.trim().toLowerCase() : "") as Op;
  if (!OPS.includes(op)) return bad(`op must be one of: ${OPS.join(", ")}`);
  const db = createServiceRoleClient();

  if (op === "rpc") {
    const fn = typeof b.fn === "string" ? b.fn.trim() : "";
    if (!IDENT.test(fn)) return bad("fn must be a function name");
    const args = b.args && typeof b.args === "object" ? (b.args as Record<string, unknown>) : {};
    const { data, error } = await db.rpc(fn, args);
    await db.from("cortex_api_log").insert({ op, table: `rpc:${fn}`, payload: args, ok: !error, error: error?.message ?? null, row_count: Array.isArray(data) ? data.length : data == null ? 0 : 1 });
    if (error) return bad(error.message, 400);
    return ok({ result: data });
  }

  const table = typeof b.table === "string" ? b.table.trim() : "";
  if (!IDENT.test(table)) return bad("table must be a table name in the public schema");
  const match = b.match && typeof b.match === "object" && !Array.isArray(b.match) ? (b.match as Record<string, unknown>) : null;
  const values = b.values;
  const columns = typeof b.columns === "string" && b.columns.trim() ? b.columns.trim() : "*";
  const limit = Math.min(Math.max(Number(b.limit ?? 100) || 100, 1), 1000);

  try {
    if (op === "select") {
      let q: AnyBuilder = (db.from(table) as Q).select(columns, { count: "exact" });
      if (match) q = applyMatch(q, match);
      q = applyFilters(q, b.filters);
      if (typeof b.order === "string" && b.order.trim()) {
        const [col, dir] = b.order.trim().split(".");
        if (!IDENT.test(col)) return bad(`bad order column "${col}"`);
        q = q.order(col, { ascending: dir !== "desc" });
      }
      const offset = Math.max(Number(b.offset ?? 0) || 0, 0);
      const { data, error, count } = await q.range(offset, offset + limit - 1);
      if (error) return bad(error.message, 400);
      return ok({ rows: data ?? [], count: count ?? (data ?? []).length, offset, limit });
    }

    if (op === "insert" || op === "upsert") {
      if (!values || typeof values !== "object") return bad("values required (object or array of objects)");
      const base = db.from(table) as AnyBuilder;
      const q = op === "insert" ? base.insert(values) : base.upsert(values, typeof b.on_conflict === "string" ? { onConflict: b.on_conflict } : undefined);
      const { data, error } = await q.select("*");
      await db.from("cortex_api_log").insert({ op, table, payload: values, ok: !error, error: error?.message ?? null, row_count: (data ?? []).length });
      if (error) return bad(error.message, 400);
      return ok({ rows: data ?? [], count: (data ?? []).length }, 201);
    }

    if (!match || !Object.keys(match).length) return bad(`${op} needs a match (which rows) — no table-wide ${op}s.`);
    if (op === "update") {
      if (!values || typeof values !== "object" || Array.isArray(values)) return bad("values required (object)");
      let q: AnyBuilder = (db.from(table) as AnyBuilder).update(values);
      q = applyMatch(q, match);
      q = applyFilters(q, b.filters);
      const { data, error } = await q.select("*");
      await db.from("cortex_api_log").insert({ op, table, match, payload: values, ok: !error, error: error?.message ?? null, row_count: (data ?? []).length });
      if (error) return bad(error.message, 400);
      return ok({ rows: data ?? [], count: (data ?? []).length });
    }
    // delete
    let q: AnyBuilder = (db.from(table) as AnyBuilder).delete();
    q = applyMatch(q, match);
    q = applyFilters(q, b.filters);
    const { data, error } = await q.select("*");
    await db.from("cortex_api_log").insert({ op, table, match, ok: !error, error: error?.message ?? null, row_count: (data ?? []).length });
    if (error) return bad(error.message, 400);
    return ok({ rows: data ?? [], count: (data ?? []).length });
  } catch (err) {
    return bad(err instanceof Error ? err.message : String(err), 400);
  }
}
