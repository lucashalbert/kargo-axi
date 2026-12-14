import { readFileSync } from "node:fs";
import { AxiError } from "axi-sdk-js";
import { type Endpoint, isParam, type ParamType } from "./schema.js";

export type Control = { dryRun: boolean; confirm: boolean; full: boolean; insecure: boolean; showSecrets: boolean; fields?: string; limit: number; timeout: number };
export type FlagSpec = { kind: "path" | "query" | "field" | "body"; required: boolean; type: ParamType; text?: boolean; description?: string };
export type Parsed = { path: Record<string, string>; query: Record<string, string[]>; fields: Record<string, unknown>; body?: unknown; control: Control };

const BOOL_FLAGS = { "dry-run": "dryRun", confirm: "confirm", full: "full", insecure: "insecure", "show-secrets": "showSecrets" } as const;
const VALUE_FLAGS = ["fields", "limit", "timeout"] as const;
const TRUE = /^(1|true|yes|on)$/i;
const FALSE = /^(0|false|no|off)$/i;
const BOOLISH = /^(1|0|true|false|yes|no|on|off)$/i;

const bad = (msg: string, help: string[] = []) => new AxiError(msg, "VALIDATION_ERROR", help);

/** Every flag an endpoint takes. Path and query names win; a body field with the same name is set through --body. */
export function flagSpecs(e: Endpoint): Record<string, FlagSpec> {
  const out: Record<string, FlagSpec> = {};
  const desc = (d?: string) => (d ? { description: d } : {});
  for (const seg of e.path.split("/").filter(isParam)) {
    const n = seg.slice(1, -1);
    out[n] = { kind: "path", required: true, type: "string", ...desc(e.path_params.find((p) => p.name === n)?.description) };
  }
  for (const p of e.query) out[p.name] ??= { kind: "query", required: p.required, type: p.type, ...desc(p.description) };
  if (e.watch) {
    out.watch ??= { kind: "query", required: false, type: "boolean", description: "Stream changes until --timeout or --limit events" };
    out.resourceVersion ??= { kind: "query", required: false, type: "string", description: "Watch from this version" };
  }
  if (e.body) {
    const what = e.body.type === "text" ? "YAML or JSON manifest(s), or @file" : "JSON, or @file";
    out.body = { kind: "body", required: e.body.required, type: "string", text: e.body.type === "text", description: `${what}${e.body.description ? `: ${e.body.description}` : ""}` };
    for (const [k, f] of Object.entries(e.body.fields ?? {})) out[k] ??= { kind: "field", required: false, type: f.type, ...desc(f.description) };
  }
  return out;
}

function coerce(flag: string, type: ParamType, raw: string): unknown {
  if (type === "boolean") {
    if (TRUE.test(raw)) return true;
    if (FALSE.test(raw)) return false;
    throw bad(`--${flag} expects a boolean (true/false), got "${raw}"`);
  }
  if (type === "integer" || type === "number") {
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || (type === "integer" && !Number.isInteger(n))) {
      throw bad(`--${flag} expects ${type === "integer" ? "an integer" : "a number"}, got "${raw}"`);
    }
    return n;
  }
  if (type === "array" || type === "object") {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      v = undefined;
    }
    if (typeof v !== "object" || v === null || Array.isArray(v) !== (type === "array")) throw bad(`--${flag} expects a JSON ${type}`);
    return v;
  }
  return raw;
}

/** `--body` value: `@file` reads the file. JSON bodies are parsed; manifests are sent as they are. */
function bodyValue(raw: string, text: boolean): unknown {
  let value = raw;
  if (raw.startsWith("@")) {
    try {
      value = readFileSync(raw.slice(1), "utf8");
    } catch (e) {
      throw bad(`Cannot read --body file ${raw.slice(1)}: ${(e as Error).message}`);
    }
  }
  if (text) return value;
  try {
    return JSON.parse(value);
  } catch {
    throw bad(raw.startsWith("@") ? `--body file ${raw.slice(1)} is not valid JSON` : "--body is not valid JSON");
  }
}

/** Parse `--flag value` tokens against the endpoint's flags. `{project}` falls back to `project`. */
export function parseFlags(tokens: string[], specs: Record<string, FlagSpec>, bound: Record<string, string>, project?: string): Parsed {
  const control: Control = { dryRun: false, confirm: false, full: false, insecure: false, showSecrets: false, limit: 100, timeout: 30 };
  const out: Parsed = { path: { ...bound }, query: {}, fields: {}, control };
  const valid = () =>
    [...Object.keys(specs).filter((k) => !(specs[k].kind === "path" && k in bound)), ...[...Object.keys(BOOL_FLAGS), ...VALUE_FLAGS].filter((k) => !specs[k])].map((k) => `--${k}`);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "-n") {
      control.dryRun = true;
      continue;
    }
    if (!tok.startsWith("--")) throw bad(`Unexpected argument ${tok}`, ["Parameters are flags: --name value"]);
    const eq = tok.indexOf("=");
    const name = tok.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : tok.slice(eq + 1);
    const spec = Object.hasOwn(specs, name) ? specs[name] : undefined;

    if (!spec && Object.hasOwn(BOOL_FLAGS, name)) {
      const v = inline ?? (BOOLISH.test(tokens[i + 1] ?? "") ? tokens[++i] : "true");
      control[BOOL_FLAGS[name as keyof typeof BOOL_FLAGS]] = coerce(name, "boolean", v) as boolean;
      continue;
    }
    if (!spec && (VALUE_FLAGS as readonly string[]).includes(name)) {
      const v = inline ?? tokens[++i];
      if (v === undefined || v.startsWith("-")) throw bad(`--${name} needs a value`);
      if (name === "fields") control.fields = v;
      else if (/^\d+$/.test(v)) control[name as "limit" | "timeout"] = Number(v);
      else throw bad(`--${name} expects a non-negative integer, got "${v}"`);
      continue;
    }
    if (!spec) throw bad(`Unknown flag --${name}`, [`Valid flags: ${valid().join(" ")} (--help always allowed)`]);

    let value = inline;
    if (value === undefined) value = spec.type === "boolean" && !BOOLISH.test(tokens[i + 1] ?? "") ? "true" : tokens[++i];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) throw bad(`--${name} needs a value`, [`Use --${name}=<value> for a value starting with --`]);

    if (spec.kind === "path") {
      if (name in bound && bound[name] !== value) throw bad(`--${name} conflicts with path value ${bound[name]}`);
      out.path[name] = value;
    } else if (spec.kind === "query") {
      if (spec.type !== "array") coerce(name, spec.type, value);
      if (out.query[name] && spec.type !== "array") throw bad(`--${name} given more than once`);
      (out.query[name] ??= []).push(spec.type === "boolean" ? String(TRUE.test(value)) : value);
    } else if (spec.kind === "body") {
      if (out.body !== undefined) throw bad("--body given more than once");
      out.body = bodyValue(value, !!spec.text);
    } else {
      if (name in out.fields) throw bad(`--${name} given more than once`);
      out.fields[name] = coerce(name, spec.type, value);
    }
  }

  if (!out.path.project && specs.project?.kind === "path" && project) out.path.project = project;
  const hasBody = out.body !== undefined || Object.keys(out.fields).length > 0;
  const missing = Object.entries(specs)
    .filter(([k, s]) => s.required && (s.kind === "path" ? !out.path[k] : s.kind === "body" ? !hasBody : !out.query[k]))
    .map(([k]) => k);
  if (missing.length) {
    throw bad(
      `Missing required flag${missing.length > 1 ? "s" : ""}: ${missing.map((m) => `--${m}`).join(", ")}`,
      missing.includes("project") ? ["Set KARGO_PROJECT for a default project, or pass --project <name>"] : [],
    );
  }
  return out;
}
