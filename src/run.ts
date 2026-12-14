import { AxiError } from "axi-sdk-js";
import { cachedLogin, login, logout } from "./auth.js";
import { access, httpError, parse, type Req, send, stream } from "./client.js";
import { CONFIG_HELP, type Config } from "./config.js";
import { flagSpecs, parseFlags, type Parsed } from "./flags.js";
import { flatten, REDACTED, redact, shape } from "./output.js";
import { type Endpoint, isParam, last, resolve, type SNode, VERB_OF, VERBS } from "./schema.js";

type Out = Record<string, unknown>;
const WRITE = (m: string) => m !== "GET";
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const verbsOf = (n: SNode) => Object.keys(n.info ?? {}).map((m) => VERB_OF[m]).join("|");
const bad = (msg: string, help: string[] = []) => new AxiError(msg, "VALIDATION_ERROR", help);
const GLOBAL =
  "-n/--dry-run (print request, send nothing), --confirm (send a write), --fields a,b.c|all, --limit N (0=all), --full, --show-secrets, --timeout <seconds> (streams), --insecure";

export const DEFAULT_LS = "/v1beta1";
/** Creating an API token returns it exactly once. */
const mintsToken = (e: Endpoint) => e.method === "POST" && last(e.path) === "api-tokens";
const holdsSecrets = (path: string) => /credentials|api-tokens/.test(path);

export function endpointHelp(verb: string, e: Endpoint, bound: Record<string, string>): Out {
  const fields = Object.entries(flagSpecs(e)).filter(([, s]) => s.kind === "field");
  const rows = Object.entries(flagSpecs(e))
    .filter(([k, s]) => s.kind !== "field" && !(s.kind === "path" && k in bound))
    .map(([k, s]) => ({
      flag: `--${k}`,
      type: s.type,
      required:
        s.kind === "path" && k === "project" ? "yes (default: KARGO_PROJECT)" : s.kind === "body" && s.required && fields.length ? "yes (or body-fields)" : s.required ? "yes" : "no",
      description: clipText(s.description ?? "", 100),
    }));
  const required = rows.filter((r) => r.required === "yes").map((r) => `${r.flag} <v>`).join(" ");
  return {
    usage: `${`kargo-axi ${verb} ${e.path} ${required}`.trim()} [flags]`,
    description: e.summary || "(undocumented)",
    method: WRITE(e.method) ? `${e.method} (changes server state: needs --confirm; preview with --dry-run)` : e.method,
    ...(rows.length ? { flags: rows } : {}),
    ...(fields.length ? { "body-fields": `${fields.map(([k, s]) => `--${k} <${s.type}>`).join(" ")} (merged over --body; object and array take JSON)` } : {}),
    ...(mintsToken(e) ? { note: "The new token is returned only once, so --show-secrets is required" } : {}),
    global: GLOBAL,
  };
}

export const VERB_HELP: Record<string, string> = Object.fromEntries(
  Object.entries({ get: "GET: read", create: "POST: create / run an action", set: "PUT: replace", patch: "PATCH: change fields", delete: "DELETE: remove (destructive)" }).map(([v, what]) => [
    v,
    `usage: kargo-axi ${v} <path> [--param value ...]${v === "get" ? "" : " --confirm | --dry-run"}\n${what}. <path> is an API path such as /v1beta1/projects/{project}/stages; {placeholders} become flags.\n` +
      `Run \`kargo-axi ${v} <path> --help\` for the endpoint's flags, \`kargo-axi ls [path]\` to browse paths.\n` +
      `examples:\n  kargo-axi ${v} /v1beta1/projects/{project}/stages --help\n  kargo-axi ls / --grep ${v === "get" ? "freight" : v}\n`,
  ]),
);

function payloadOf(p: Parsed, e: Endpoint): { body: string; type: string } | undefined {
  const hasFields = Object.keys(p.fields).length > 0;
  if (!hasFields && p.body === undefined) return undefined;
  if (e.body?.type === "text") return { body: p.body as string, type: "text/plain" };
  const base = p.body ?? {};
  if (hasFields && (typeof base !== "object" || Array.isArray(base))) throw bad("Field flags need an object --body (or none)");
  return { body: JSON.stringify(hasFields ? { ...(base as object), ...p.fields } : base), type: "application/json" };
}

/** Request as printed by --dry-run: no credential leaves the process. */
async function preview(cfg: Config, req: Req, template: string): Promise<Out> {
  let body: unknown;
  if (req.type === "application/json") body = redact(JSON.parse(req.body!), holdsSecrets(template));
  // ponytail: no YAML parser; a manifest that mentions anything secret is withheld whole.
  else if (req.body !== undefined) body = /secret|password|token|stringData|private.?key/i.test(req.body) ? `${REDACTED} (${req.body.length} chars, mentions secrets)` : req.body;
  return {
    method: req.method,
    url: req.url,
    authorization: `Bearer ${REDACTED}`,
    "cloudflare-access": cfg.cfId ? "service token headers" : cfg.cloudflared ? "cloudflared session, if any" : "off",
    ...(body !== undefined ? { body } : {}),
  };
}

/** The one chance to read a new token: decoded from the Secret and never truncated. */
function mintedToken(secret: any): Out {
  const token = secret?.data?.token ? Buffer.from(secret.data.token, "base64").toString() : secret?.stringData?.token;
  if (!token) throw new AxiError("The server's reply carries no token", "RUNTIME_ERROR", ["Delete the new API token and create it again"]);
  return { name: secret.metadata?.name, token, help: ["Use it as KARGO_TOKEN; it cannot be read again"] };
}

/** /resources echoes every manifest back; list what changed instead. */
function applied(results: Record<string, any>[]): Out {
  const rows = results.flatMap((r) =>
    Object.entries(r)
      .filter(([k]) => k.endsWith("ResourceManifest"))
      .map(([k, m]) => ({ action: k.slice(0, -"ResourceManifest".length), kind: m.kind, name: m.metadata?.name, namespace: m.metadata?.namespace ?? null })),
  );
  return { resources: rows.length ? rows : "0 results", help: ["Add `--full` to see the returned manifests"] };
}

async function watch(cfg: Config, req: Req, p: Parsed, logs: boolean): Promise<Out> {
  const { limit, timeout } = p.control;
  let text = "";
  const events: Out[] = [];
  const reason = await stream(cfg, req, timeout, (event, data) => {
    const d = parse(data) as any;
    if (event === "error") throw new AxiError(`Stream error: ${d?.message ?? data}`, "RUNTIME_ERROR");
    if (logs) {
      text += data; // events are chunks, not lines
      return true;
    }
    const object = redact(d?.object ?? d);
    events.push({ event: d?.type ?? event, ...(object && typeof object === "object" ? flatten(object as Record<string, any>) : { data: object }) });
    return limit === 0 || events.length < limit;
  });
  const stopped = reason === "timeout" ? `after --timeout ${timeout}s` : reason === "limit" ? `at --limit ${limit}` : "server closed the stream";
  if (logs) {
    const lines = text.replace(/\n$/, "").split("\n");
    if (!text) return { logs: "0 lines", stopped };
    const shown = limit > 0 ? lines.slice(-limit) : lines;
    return { ...(shown.length < lines.length ? { count: `last ${shown.length} of ${lines.length} lines` } : {}), logs: shown.join("\n"), stopped };
  }
  return { events: events.length ? events : "0 events", stopped };
}

export async function callCommand(verb: string, args: string[], cfg: Config): Promise<Out | string> {
  const method = VERBS[verb];
  const path = args[0];
  if (!path || path === "--help") return VERB_HELP[verb] ?? "";
  if (!path.startsWith("/")) throw bad(`Expected an API path starting with /, got ${path}`, [`Run \`kargo-axi ls ${DEFAULT_LS}\` to browse paths`]);

  const r = resolve(path, method);
  const e = r.node.info?.[method];
  if (!e) {
    const have = verbsOf(r.node);
    throw bad(`${r.template} has no ${method} (${verb})`, [have ? `Available here: ${have}` : `Not an endpoint; run \`kargo-axi ls ${r.template}\``]);
  }
  const rest = args.slice(1);
  if (rest.includes("--help")) return endpointHelp(verb, e, r.bound);

  const p = parseFlags(rest, flagSpecs(e), r.bound, cfg.project);
  const conf = p.control.insecure ? { ...cfg, insecure: true } : cfg;
  const real = r.template
    .split("/")
    .map((s) => {
      if (!isParam(s)) return s;
      const v = p.path[s.slice(1, -1)];
      if (v === "." || v === "..") throw bad(`${s} cannot be "${v}"`);
      return encodeURIComponent(v);
    })
    .join("/");
  const qs = new URLSearchParams(Object.entries(p.query).flatMap(([k, vs]) => vs.map((v): [string, string] => [k, v]))).toString();
  const req: Req = { method, url: `${conf.url ?? "https://<KARGO_URL>"}${real}${qs ? `?${qs}` : ""}`, ...payloadOf(p, e) };

  if (p.control.dryRun) {
    return { "dry-run": await preview(conf, req, r.template), help: [`Run again ${WRITE(method) ? "with --confirm instead of" : "without"} --dry-run to send it`] };
  }
  if (WRITE(method) && !p.control.confirm) {
    throw bad(`${verb} ${real} changes server state; add --confirm to send it`, [`Preview first with \`kargo-axi ${verb} ${path} ... --dry-run\``]);
  }
  if (mintsToken(e) && !p.control.showSecrets) throw bad("The new token is returned only once; add --show-secrets to see it");
  if (e.stream || p.query.watch?.[0] === "true") return watch(conf, req, p, !!e.stream);

  const reply = await send(conf, req);
  if (reply.status >= 400) {
    if (method === "DELETE" && reply.status === 404) return { result: `no-op: already absent (DELETE ${real}; HTTP 404: ${reply.message})` };
    throw httpError(reply);
  }
  // /resources answers per manifest: a 2xx can still hold failures.
  const failed = ((reply.data as any)?.results ?? []).map((x: any) => x?.error).filter(Boolean);
  if (WRITE(method) && failed.length) throw new AxiError(`${failed.length} manifest(s) failed: ${failed.join("; ")}`, "RUNTIME_ERROR", ["The other manifests were applied"]);

  if (mintsToken(e)) return mintedToken(reply.data);
  if (failed.length === 0 && (reply.data as any)?.results && !p.control.full) return applied((reply.data as any).results);
  const data = p.control.showSecrets ? reply.data : redact(reply.data, holdsSecrets(r.template));
  if (WRITE(method) && (data === null || data === "")) return { result: `ok (${method} ${real})` };
  const key = last(r.template.replace(/\/\{[^}]+\}$/, "")).replace(/[^\w-]/g, "_") || "data";
  const s = shape(data, { key, ...p.control });
  const out: Out = {};
  const help: string[] = [];
  if (s.rows) {
    const total = s.total ?? s.rows;
    if (total > s.shown!) out.count = `${s.shown} of ${total} total`;
    if (s.rows > s.shown!) help.push(`Run \`kargo-axi ${verb} ${path} --limit 0\` for all ${s.rows} returned rows`);
    if (total > s.rows && e.query.some((q) => q.name === "pageSize")) help.push("Page with `--pageSize <n> --page <i>` (first page is 0)");
    help.push("Add `--fields a,b.c` to choose columns (`--fields all` for every column)");
    const item = r.node.children?.find((c) => isParam(last(c.path)) && c.info?.GET);
    if (item) help.push(`Run \`kargo-axi get ${path}/<${last(item.path).slice(1, -1)}>\` for one item`);
  }
  Object.assign(out, s.out);
  if (s.clipped) help.push("Add `--full` for untruncated text");
  return help.length ? { ...out, help } : out;
}

function descendants(n: SNode): SNode[] {
  return (n.children ?? []).flatMap((c) => [c, ...descendants(c)]);
}

export function lsCommand(args: string[]): Out {
  const path = args[0]?.startsWith("/") ? args[0] : DEFAULT_LS;
  const rest = args[0]?.startsWith("/") ? args.slice(1) : args;
  let all = false;
  let grep: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--all") all = true;
    else if (rest[i] === "--grep" && rest[i + 1] && !rest[i + 1].startsWith("-")) grep = rest[++i].toLowerCase();
    else if (rest[i] === "--grep") throw bad("--grep needs a value");
    else throw bad(`Unknown argument ${rest[i]} for \`ls\``, ["Valid: [path] --all --grep <text> (--help always allowed)"]);
  }
  const r = resolve(path);
  const nodes = all || grep ? descendants(r.node).filter((n) => n.info) : (r.node.children ?? []);
  const row = (n: SNode) => ({ path: n.path, verbs: verbsOf(n) || "(none)", summary: clipText(Object.values(n.info ?? {})[0]?.summary ?? "", 80) });
  const match = (n: SNode) => `${n.path} ${verbsOf(n)} ${Object.values(n.info ?? {}).map((e) => e.summary).join(" ")}`.toLowerCase().includes(grep!);
  const rows = nodes.filter((n) => !grep || match(n)).map(row);
  const out: Out = { path: r.template, verbs: verbsOf(r.node) || "(none)" };
  out[grep ? "matches" : "paths"] = rows.length ? rows : grep ? `0 paths match ${grep}` : "0 sub-paths (leaf)";
  const help = ["Run `kargo-axi get <path> --help` (or create/set/patch/delete) for an endpoint's flags"];
  if (!all && !grep && rows.length) help.push(`Run \`kargo-axi ls ${path} --all\` for every nested path, or \`--grep <text>\` to search`);
  return { ...out, help };
}

export async function loginCommand(args: string[], cfg: Config): Promise<Out> {
  const o = { admin: false, deviceCode: false, port: 0, browser: true };
  let { insecure, browser } = cfg;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--admin") o.admin = true;
    else if (args[i] === "--device-code") o.deviceCode = true;
    else if (args[i] === "--no-browser") o.browser = false;
    else if (args[i] === "--insecure") insecure = true;
    else if (args[i] === "--browser" && args[i + 1]) browser = args[++i];
    else if (args[i] === "--port" && /^\d+$/.test(args[i + 1] ?? "") && Number(args[i + 1]) < 65536) o.port = Number(args[++i]);
    else throw bad(`Unknown or incomplete argument ${args[i]} for \`login\``, ["Valid: --device-code --port <n> --browser <app|command> --no-browser --admin --insecure"]);
  }
  const l = await login({ ...cfg, insecure, browser }, o);
  return {
    login: `ok (${cfg.url})`,
    refresh: l.refreshToken ? "automatic" : "none; log in again when it expires",
    ...(cfg.token ? { warning: "KARGO_TOKEN is set and takes precedence over this login" } : {}),
  };
}

export function logoutCommand(args: string[], cfg: Config): Out {
  if (args.length) throw bad(`Unknown argument ${args[0]} for \`logout\``);
  return { logout: logout(cfg) ? "removed the cached login" : "no-op: no cached login" };
}

export async function homeCommand(cfg: Config): Promise<Out> {
  if (!cfg.url) return { server: "not configured", help: CONFIG_HELP };
  const state = { server: cfg.url, "cloudflare-access": (await access(cfg)).mode, project: cfg.project ?? "(none; set KARGO_PROJECT or pass --project)" };
  const auth = cfg.token ? "KARGO_TOKEN" : cachedLogin(cfg) ? "cached login" : undefined;
  if (!auth) return { ...state, auth: "not logged in", help: ["Run `kargo-axi login` (or set KARGO_TOKEN)"] };
  const reply = await send(cfg, { method: "GET", url: `${cfg.url}/v1beta1/projects` });
  if (reply.status >= 400) throw httpError(reply);
  const s = shape(reply.data, { key: "projects", limit: 50, full: false, fields: "name,ready" });
  return {
    ...state,
    auth,
    ...(s.total !== undefined && s.total > s.shown! ? { count: `${s.shown} of ${s.total} total` } : {}),
    ...s.out,
    help: [
      "Run `kargo-axi get /v1beta1/projects/{project}/stages --project <name>` for a project's stages",
      "Run `kargo-axi ls / --grep <text>` to search the API, `kargo-axi <verb> <path> --help` for flags",
    ],
  };
}
