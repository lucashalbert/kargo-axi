// Refresh src/apidoc.json from the Kargo OpenAPI (Swagger 2.0) spec.
//   npm run update-schema [-- <url-or-file>]
import { readFile, writeFile } from "node:fs/promises";
import type { Api, Endpoint, Param, ParamType } from "../src/schema.js";

const SRC = process.argv[2] ?? "https://docs.kargo.io/swagger.json";
const spec = JSON.parse(/^https?:/.test(SRC) ? await (await fetch(SRC)).text() : await readFile(SRC, "utf8"));

/** `watch=true` (SSE) is served by these GETs but missing from the spec (pkg/server in akuity/kargo). */
const WATCH = ["stages", "stages/{stage}", "warehouses", "warehouses/{warehouse}", "promotions", "promotions/{promotion}", "freight", "config"]
  .map((p) => `/v1beta1/projects/{project}/${p}`)
  .concat("/v1beta1/system/cluster-config");

type Schema = { $ref?: string; allOf?: Schema[]; type?: string; description?: string; properties?: Record<string, Schema> };
const deref = (s: Schema = {}): Schema => {
  const ref = s.$ref ?? s.allOf?.[0]?.$ref;
  return ref ? deref(spec.definitions[ref.split("/").pop()!]) : s;
};
const typeOf = (s: Schema): ParamType => {
  const t = deref(s).type ?? (s.properties || s.$ref || s.allOf ? "object" : "string");
  return t === "boolean" || t === "integer" || t === "number" || t === "array" || t === "object" ? t : "string";
};
const clean = (s?: string) => s?.replace(/\s+/g, " ").trim() || undefined;
const opt = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== false)) as T;

const endpoints: Endpoint[] = [];
for (const [path, ops] of Object.entries<Record<string, any>>(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    const params: any[] = op.parameters ?? [];
    const of = (where: string): Param[] =>
      params
        .filter((p) => p.in === where)
        .map((p) => ({ name: p.name, required: !!p.required, type: typeOf(p), ...opt({ description: clean(p.description) }) }));
    const body = params.find((p) => p.in === "body");
    const shape = body ? deref(body.schema) : {};
    const fields = Object.fromEntries(
      Object.entries(shape.properties ?? {}).map(([n, s]) => [n, opt({ type: typeOf(s), description: clean(s.description) })]),
    );
    endpoints.push({
      method: method.toUpperCase(),
      path,
      summary: clean(op.summary) ?? "",
      path_params: of("path"),
      query: of("query"),
      ...(body
        ? {
            body: {
              type: shape.type === "string" ? "text" : "json",
              required: !!body.required,
              ...opt({ description: clean(body.description), fields: Object.keys(fields).length ? fields : undefined }),
            },
          }
        : {}),
      ...(op.produces?.includes("text/event-stream") ? { stream: true } : {}),
      ...(method === "get" && WATCH.includes(path) ? { watch: true } : {}),
    });
  }
}

const api: Api = { source: SRC.startsWith("http") ? SRC : "local file", version: spec.info.version, endpoints };
await writeFile(new URL("../src/apidoc.json", import.meta.url), `${JSON.stringify(api)}\n`);
const by = (m: string) => endpoints.filter((e) => e.method === m).length;
console.log(`wrote src/apidoc.json (${endpoints.length} methods: ${["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => `${by(m)} ${m}`).join(", ")})`);
const lost = WATCH.filter((p) => !endpoints.some((e) => e.path === p && e.watch));
if (lost.length) console.error(`warning: watch paths no longer in the spec: ${lost.join(", ")}`);
