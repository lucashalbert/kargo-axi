import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { AxiError } from "axi-sdk-js";
import { bearer } from "./auth.js";
import { CONFIG_HELP, type Config } from "./config.js";

export type Req = { method: string; url: string; body?: string; type?: string };
export type Raw = { status: number; statusMessage: string; text: string; headers: http.IncomingHttpHeaders };
export type Reply = { status: number; message: string; data: unknown };

const TIMEOUT_MS = 30_000;

const sameOrigin = (cfg: Config, url: string) => !!cfg.url && new URL(url).origin === new URL(cfg.url).origin;

export type Access = { mode: "service token" | "cloudflared session" | "none"; headers: Record<string, string> };

/** The user's Cloudflare Access session token, if `cloudflared` is installed and logged in. */
function cloudflaredToken(cfg: Config): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(cfg.cloudflaredBin, ["access", "token", `-app=${cfg.url}`], { env: cfg.env, timeout: 15_000 }, (err, stdout) => {
      const token = stdout.trim();
      done(!err && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) ? token : undefined);
    });
  });
}

const sessions = new WeakMap<Config, Promise<Access>>();

export function access(cfg: Config): Promise<Access> {
  let a = sessions.get(cfg);
  if (!a) {
    a = (async (): Promise<Access> => {
      if (cfg.cfId) return { mode: "service token", headers: { "CF-Access-Client-Id": cfg.cfId, "CF-Access-Client-Secret": cfg.cfSecret! } };
      const t = cfg.cloudflared && cfg.url ? await cloudflaredToken(cfg) : undefined;
      return t ? { mode: "cloudflared session", headers: { "cf-access-token": t } } : { mode: "none", headers: {} };
    })();
    sessions.set(cfg, a);
  }
  return a;
}

/** Cloudflare Access answers with a redirect to its login page, or 401/403 with its own markers. */
function blockedByAccess(status: number, h: http.IncomingHttpHeaders, text: string): boolean {
  if (status >= 300 && status < 400) return /cloudflareaccess\.com|\/cdn-cgi\/access\//.test(h.location ?? "");
  if (status !== 401 && status !== 403) return false;
  return !!(h["cf-access-aud"] || h["cf-access-domain"]) || /cloudflare ?access/i.test(text);
}

function accessError(cfg: Config): AxiError {
  return new AxiError("Blocked by Cloudflare Access", "AUTH_ERROR", [
    cfg.cfId
      ? "Check CF_ACCESS_CLIENT_ID/CF_ACCESS_CLIENT_SECRET and that the Access policy allows this service token (Service Auth)"
      : `Run \`cloudflared access login ${cfg.url}\` (set KARGO_CLOUDFLARED=<path> if it is not on PATH), or set CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET`,
  ]);
}

function connectionError(e: Error & { code?: string }, url: string): AxiError {
  const tls = /certificate|self[- ]signed/i.test(`${e.code} ${e.message}`);
  return new AxiError(`Cannot reach ${new URL(url).origin}: ${e.message || e.code}`, "CONNECTION_ERROR", [
    tls ? "Trust the server CA with NODE_EXTRA_CA_CERTS=<ca.pem>, or set KARGO_INSECURE=1 (or --insecure)" : "Check KARGO_URL and the network",
  ]);
}

/** One HTTP exchange. Cloudflare and --insecure apply only to the KARGO_URL origin (an external IdP gets neither). */
async function open(cfg: Config, req: Req, headers: Record<string, string>, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const url = new URL(req.url);
  const ours = sameOrigin(cfg, req.url);
  const options: https.RequestOptions = {
    method: req.method,
    headers: { Accept: "application/json", ...headers, ...(ours ? (await access(cfg)).headers : {}), ...(req.type ? { "Content-Type": req.type } : {}) },
    timeout: signal ? 0 : TIMEOUT_MS,
    signal,
  };
  if (url.protocol === "https:" && ours && cfg.insecure) options.rejectUnauthorized = false;
  return new Promise((resolve, reject) => {
    const r = (url.protocol === "https:" ? https : http).request(url, options, resolve);
    r.on("timeout", () => r.destroy(new Error("request timed out")));
    r.on("error", (e) => reject(signal?.aborted ? e : connectionError(e, req.url)));
    // Without Content-Length, Node sends DELETE bodies unframed.
    if (req.body !== undefined) r.setHeader("Content-Length", Buffer.byteLength(req.body));
    r.end(req.body);
  });
}

function read(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", reject);
  });
}

export async function raw(cfg: Config, req: Req, headers: Record<string, string> = {}): Promise<Raw> {
  const res = await open(cfg, req, headers);
  const out = { status: res.statusCode ?? 0, statusMessage: res.statusMessage ?? "", text: await read(res), headers: res.headers };
  if (sameOrigin(cfg, req.url) && blockedByAccess(out.status, out.headers, out.text)) throw accessError(cfg);
  return out;
}

export const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text || null;
  }
};

/** Error bodies: Kargo `{error}`, Kubernetes-style `{message}`, OAuth `{error, error_description}`. */
export function messageOf(r: { status: number; statusMessage: string }, data: unknown): string {
  const j = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const parts = [j.error, j.error_description, j.message, typeof data === "string" ? data.slice(0, 300) : undefined];
  const texts = parts.filter((p): p is string => typeof p === "string" && !!p.trim());
  return [...new Set(texts)].join("; ") || r.statusMessage;
}

const configured = (cfg: Config) => {
  if (!cfg.url) throw new AxiError("KARGO_URL is not set", "CONFIG_ERROR", CONFIG_HELP);
};

export async function send(cfg: Config, req: Req): Promise<Reply> {
  configured(cfg);
  const r = await raw(cfg, req, { Authorization: `Bearer ${await bearer(cfg)}` });
  const data = parse(r.text);
  return { status: r.status, message: messageOf(r, data), data };
}

export function httpError(r: { status: number; message: string }): AxiError {
  const hint: Record<number, string> = {
    401: "Run `kargo-axi login`, or set a fresh KARGO_TOKEN",
    403: "Your Kargo role does not allow this call",
    404: "Check the project and names in the path; run `kargo-axi ls` to browse paths",
    409: "It already exists; read it with `kargo-axi get` or change it with `kargo-axi set`/`patch`",
    501: "This feature is disabled on the server",
  };
  return new AxiError(`HTTP ${r.status}: ${r.message}`, `HTTP_${r.status}`, hint[r.status] ? [hint[r.status]] : []);
}

/** Server-Sent Events: hand each event's data to `onEvent` until it returns false, the stream ends, or `seconds` pass. */
export async function stream(cfg: Config, req: Req, seconds: number, onEvent: (event: string, data: string) => boolean): Promise<"ended" | "timeout" | "limit"> {
  configured(cfg);
  const headers = { Authorization: `Bearer ${await bearer(cfg)}`, Accept: "text/event-stream" };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(seconds, 1) * 1000);
  try {
    const res = await open(cfg, req, headers, abort.signal);
    const status = res.statusCode ?? 0;
    if (status !== 200) {
      const text = await read(res);
      if (blockedByAccess(status, res.headers, text)) throw accessError(cfg);
      throw httpError({ status, message: messageOf({ status, statusMessage: res.statusMessage ?? "" }, parse(text)) });
    }
    let buffer = "";
    res.setEncoding("utf8");
    for await (const chunk of res) {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const field = (name: string) => lines.filter((l) => l.startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).replace(/^ /, ""));
        if (field("data").length && !onEvent(field("event")[0] ?? "message", field("data").join("\n"))) {
          res.destroy();
          return "limit";
        }
      }
    }
    return "ended";
  } catch (e) {
    if (abort.signal.aborted) return "timeout";
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
