const CELL_MAX = 120;
const TEXT_MAX = 500;
const MAX_COLS = 4; // AXI principle 2: 3-4 fields per list item; --fields exposes more columns
export const REDACTED = "<redacted>";

type Row = Record<string, any>;
export type Shaped = { out: Record<string, unknown>; clipped: boolean; rows?: number; shown?: number; total?: number };

const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || typeof v !== "object";

const SECRET = /(password|passwd|secret|token|private[-_]?key|api[-_]?key|credential)/i;
/** Named like secrets, but are not (`tokenEndpoint`, `secretName`, `tokenType`). */
const NOT_SECRET = /(url|uri|endpoint|name|type|enabled|id)$/i;
const PUBLIC_DATA = /^(repoURL(IsRegex)?|username)$/i;

/** Mask secret-named strings everywhere, and `data`/`stringData` of Secrets (or of everything with `secretData`). */
export function redact(v: unknown, secretData = false): unknown {
  if (Array.isArray(v)) return v.map((x) => redact(x, secretData));
  if (!isObj(v)) return v;
  const isSecret = secretData || v.kind === "Secret";
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      // "true"/"false" are flags, not secrets (label `rbac.kargo.akuity.io/api-token: "true"`).
      if (typeof x === "string" && SECRET.test(k) && !NOT_SECRET.test(k) && !/^(true|false)?$/.test(x)) return [k, REDACTED];
      if (isSecret && (k === "data" || k === "stringData") && isObj(x)) {
        return [k, Object.fromEntries(Object.entries(x).map(([n, val]) => [n, PUBLIC_DATA.test(n) ? val : REDACTED]))];
      }
      return [k, redact(x, isSecret)];
    }),
  );
}

/** Drop Kubernetes bookkeeping (and the last-applied copy of the whole object). */
export function slim(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(slim);
  if (!isObj(v)) return v;
  const out: Row = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, slim(x)]));
  if (isObj(out.metadata)) {
    const { managedFields: _, annotations, ...meta } = out.metadata;
    const { "kubectl.kubernetes.io/last-applied-configuration": _last, ...kept } = annotations ?? {};
    out.metadata = { ...meta, ...(Object.keys(kept).length ? { annotations: kept } : {}) };
  }
  return out;
}

/** One list row from a Kubernetes-style object, most useful columns first. */
export function flatten(o: Row): Row {
  if (!isObj(o.metadata)) return o;
  if (isObj(o.involvedObject)) {
    return { type: o.type, reason: o.reason, object: `${o.involvedObject.kind}/${o.involvedObject.name}`, message: o.message, name: o.metadata.name };
  }
  const ready = o.status?.conditions?.find?.((c: Row) => c.type === "Ready")?.status;
  const row = {
    name: o.metadata.name,
    alias: o.alias,
    type: o.type,
    stage: o.spec?.stage,
    phase: o.status?.phase,
    health: o.status?.health?.status,
    ready,
    freight: o.spec?.freight ?? o.status?.freightSummary,
    created: o.metadata.creationTimestamp,
  };
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined));
}

/** Rows of a list reply: a plain array, `{items}`, or Freight's `{groups: {"": {items}}}`. */
export function rowsOf(data: unknown): { rows: unknown[]; total?: number } | undefined {
  if (Array.isArray(data)) return { rows: data };
  if (!isObj(data)) return undefined;
  if (data.items === null) return { rows: [] }; // Go's empty slice
  if (Array.isArray(data.items)) return { rows: data.items, total: typeof data.total === "number" ? data.total : undefined };
  if (isObj(data.groups)) return { rows: Object.values(data.groups).flatMap((g: any) => g?.items ?? []) };
  return undefined;
}

function clip(v: unknown, max: number, full: boolean, state: { clipped: boolean }): unknown {
  if (typeof v === "string" && !full && v.length > max) {
    state.clipped = true;
    return `${v.slice(0, max)}... (truncated, ${v.length} chars total)`;
  }
  if (Array.isArray(v)) return v.map((x) => clip(x, max, full, state));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, max, full, state)]));
  return v;
}

const dig = (o: unknown, path: string) => path.split(".").reduce<any>((v, k) => v?.[k], o);

export function shape(data: unknown, o: { key: string; fields?: string; limit: number; full: boolean }): Shaped {
  const state = { clipped: false };
  const wanted = o.fields && o.fields !== "all" ? o.fields.split(",").map((s) => s.trim()) : undefined;
  const list = rowsOf(data);

  if (list) {
    if (list.rows.length === 0) return { out: { [o.key]: "0 results" }, clipped: false, rows: 0, shown: 0, total: list.total };
    const shown = o.limit > 0 ? list.rows.slice(0, o.limit) : list.rows;
    const counts = { rows: list.rows.length, shown: shown.length, total: list.total };
    if (!shown.every(isObj)) return { out: { [o.key]: clip(shown, TEXT_MAX, o.full, state) }, clipped: state.clipped, ...counts };
    const raw = shown as Row[];
    const flat = o.fields === "all" ? raw.map((r) => slim(r) as Row) : raw.map(flatten);
    const keys = [...new Set(flat.flatMap(Object.keys))];
    const cols = wanted ?? (o.fields === "all" ? keys : keys.filter((k) => flat.some((r) => r[k] != null && isScalar(r[k]))).slice(0, MAX_COLS));
    const cells = flat.map((r, i) =>
      Object.fromEntries(
        cols.map((c) => {
          const v = r[c] ?? dig(raw[i], c) ?? null;
          return [c, clip(isScalar(v) ? v : JSON.stringify(v), CELL_MAX, o.full, state)];
        }),
      ),
    );
    return { out: { [o.key]: cells }, clipped: state.clipped, ...counts };
  }

  if (data === null || data === undefined || data === "") return { out: { result: "ok" }, clipped: false };
  const value = o.full ? data : slim(data);
  if (isObj(value)) {
    if (Object.keys(value).length === 0) return { out: { [o.key]: "0 entries" }, clipped: false };
    const body = wanted ? Object.fromEntries(wanted.map((c) => [c, dig(value, c) ?? null])) : value;
    return { out: { [o.key]: clip(body, TEXT_MAX, o.full, state) }, clipped: state.clipped };
  }
  return { out: { [o.key]: clip(value, TEXT_MAX, o.full, state) }, clipped: state.clipped };
}
