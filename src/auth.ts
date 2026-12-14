// Kargo login, matching `kargo login`: public server config -> OIDC discovery -> authorization code + PKCE
// on http://localhost:<port>/auth/callback (or device code). The ID token is the bearer token.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { messageOf, parse, raw } from "./client.js";
import { CONFIG_HELP, type Config } from "./config.js";

export type Login = { url: string; idToken: string; refreshToken?: string; tokenEndpoint?: string; clientId?: string };

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const fail = (msg: string, help: string[] = []) => new AxiError(msg, "AUTH_ERROR", help);

const file = (cfg: Config) => join(cfg.dir, "token.json");

export function cachedLogin(cfg: Config): Login | undefined {
  try {
    const l = JSON.parse(readFileSync(file(cfg), "utf8")) as Login;
    return l.url === cfg.url ? l : undefined; // never send one server's token to another
  } catch {
    return undefined;
  }
}

/** Written to a new 0600 file, then renamed over the old one. */
function save(cfg: Config, login: Login): void {
  mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
  const tmp = `${file(cfg)}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(login), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file(cfg));
}

export function logout(cfg: Config): boolean {
  if (!cachedLogin(cfg)) return false;
  rmSync(file(cfg), { force: true });
  return true;
}

/** `exp` of a JWT in ms; undefined when the token carries none. */
export function expiry(jwt: string): number | undefined {
  const exp = (parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as { exp?: number } | null)?.exp;
  return typeof exp === "number" ? exp * 1000 : undefined;
}

type Tokens = { id_token?: string; refresh_token?: string; error?: string };

async function postForm(cfg: Config, url: string, params: Record<string, string>) {
  const r = await raw(cfg, { method: "POST", url, body: new URLSearchParams(params).toString(), type: "application/x-www-form-urlencoded" });
  const data = parse(r.text);
  return { status: r.status, data: (data ?? {}) as Tokens & Record<string, unknown>, message: messageOf(r, data) };
}

async function getJson(cfg: Config, url: string, what: string): Promise<Record<string, any>> {
  const r = await raw(cfg, { method: "GET", url });
  const data = parse(r.text);
  if (r.status !== 200 || typeof data !== "object" || data === null) throw fail(`Cannot read ${what}: HTTP ${r.status} from ${url}`);
  return data as Record<string, any>;
}

/** KARGO_TOKEN as is; else the cached login, refreshed when it is about to expire. */
export async function bearer(cfg: Config): Promise<string> {
  if (cfg.token) return cfg.token;
  const l = cachedLogin(cfg);
  if (!l) throw fail("Not logged in to Kargo", ["Run `kargo-axi login`, or set KARGO_TOKEN"]);
  const exp = expiry(l.idToken);
  if (exp === undefined || exp - 30_000 > Date.now()) return l.idToken;
  if (l.refreshToken && l.tokenEndpoint && l.clientId) {
    const r = await postForm(cfg, l.tokenEndpoint, { grant_type: "refresh_token", refresh_token: l.refreshToken, client_id: l.clientId });
    if (r.status === 200 && r.data.id_token) {
      save(cfg, { ...l, idToken: r.data.id_token, refreshToken: r.data.refresh_token ?? l.refreshToken });
      return r.data.id_token;
    }
  }
  throw fail("Kargo login expired", ["Run `kargo-axi login`"]);
}

export type LoginOptions = { admin?: boolean; deviceCode?: boolean; port?: number; browser?: boolean; log?: (msg: string) => void };

async function publicConfig(cfg: Config) {
  return getJson(cfg, `${cfg.url}/v1beta1/system/public-server-config`, "Kargo's public server config");
}

async function provider(cfg: Config) {
  const oidc = (await publicConfig(cfg)).oidcConfig;
  if (!oidc?.issuerUrl) throw fail("This Kargo server has no OIDC login", ["Set KARGO_TOKEN, or use `kargo-axi login --admin`"]);
  const issuer = String(oidc.issuerUrl).replace(/\/$/, "");
  const meta = await getJson(cfg, `${issuer}/.well-known/openid-configuration`, "OIDC discovery");
  if (String(meta.issuer).replace(/\/$/, "") !== issuer) throw fail(`OIDC discovery names another issuer: ${meta.issuer}`);
  const scopes: string[] = [...new Set<string>(["openid", ...(oidc.scopes ?? []), ...(meta.scopes_supported?.includes("offline_access") ? ["offline_access"] : [])])];
  return { meta, clientId: String(oidc.cliClientId || oidc.clientId), scope: scopes.join(" ") };
}

export async function login(cfg: Config, o: LoginOptions = {}): Promise<Login> {
  if (!cfg.url) throw new AxiError("KARGO_URL is not set", "CONFIG_ERROR", CONFIG_HELP);
  const log = o.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  let result: Login;
  if (o.admin) {
    if (!cfg.adminPassword) throw new AxiError("--admin needs KARGO_ADMIN_PASSWORD", "VALIDATION_ERROR");
    const r = await raw(cfg, { method: "POST", url: `${cfg.url}/v1beta1/login` }, { Authorization: `Bearer ${cfg.adminPassword}` });
    const data = parse(r.text) as { idToken?: string } | null;
    if (r.status !== 200 || !data?.idToken) throw fail(`Admin login failed: HTTP ${r.status}: ${messageOf(r, data)}`);
    result = { url: cfg.url, idToken: data.idToken };
  } else {
    const p = await provider(cfg);
    const tokens = o.deviceCode ? await deviceFlow(cfg, p, log) : await codeFlow(cfg, p, o, log);
    if (!tokens.id_token) throw fail("The identity provider returned no id_token");
    result = { url: cfg.url, idToken: tokens.id_token, refreshToken: tokens.refresh_token, tokenEndpoint: p.meta.token_endpoint, clientId: p.clientId };
  }
  // With --insecure the server is unverified, so keep no long-lived refresh token.
  if (cfg.insecure) delete result.refreshToken;
  save(cfg, result);
  return result;
}

type Provider = Awaited<ReturnType<typeof provider>>;

/** The system default, or `cfg.browser`. The URL is always its own argument, never shell text. */
function openBrowser(cfg: Config, url: string, log: (m: string) => void): void {
  const mac = process.platform === "darwin";
  const system = mac ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
  const [cmd, ...args] = !cfg.browser ? system : mac ? ["open", "-a", cfg.browser] : [cfg.browser];
  const failed = () => cfg.browser && log(`Could not open ${cfg.browser}; open the URL above yourself.`);
  spawn(cmd, [...args, url], { env: cfg.env, stdio: "ignore", detached: true })
    .on("error", failed)
    .on("exit", (code) => code && failed())
    .unref();
}

async function codeFlow(cfg: Config, p: Provider, o: LoginOptions, log: (m: string) => void): Promise<Tokens> {
  const verifier = randomBytes(64).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", (e) => reject(fail(`Cannot listen for the callback: ${e.message}`, ["Pick another --port"])));
    server.listen(o.port ?? 0, "localhost", resolve);
  });
  const redirect = `http://localhost:${(server.address() as AddressInfo).port}/auth/callback`;
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(fail("Timed out waiting for the browser login")), LOGIN_TIMEOUT_MS);
      server.on("request", (req, res) => {
        const u = new URL(req.url ?? "/", redirect);
        // Anything without our state is not the answer to this login.
        if (u.pathname !== "/auth/callback" || u.searchParams.get("state") !== state) return res.writeHead(400).end();
        const got = u.searchParams.get("code");
        res.writeHead(got ? 200 : 400, { "Content-Type": "text/plain", Connection: "close" });
        res.end(got ? "Logged in. You can close this tab and return to kargo-axi." : "Login failed. See kargo-axi.");
        if (got) resolve(got);
        else reject(fail(`Login refused: ${u.searchParams.get("error_description") ?? u.searchParams.get("error") ?? "no code"}`));
      });
      const auth = new URL(p.meta.authorization_endpoint);
      for (const [k, v] of Object.entries({
        response_type: "code",
        client_id: p.clientId,
        redirect_uri: redirect,
        scope: p.scope,
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }))
        auth.searchParams.set(k, v);
      const opening = o.browser !== false && cfg.browser ? ` (opening it with ${cfg.browser})` : "";
      log(`To log in, open this URL in a browser on this machine${opening}:\n\n${auth}\n`);
      if (o.browser !== false) openBrowser(cfg, auth.toString(), log);
    });
    const r = await postForm(cfg, p.meta.token_endpoint, { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: p.clientId, code_verifier: verifier });
    if (r.status !== 200) throw fail(`Token exchange failed: HTTP ${r.status}: ${r.message}`);
    return r.data;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}

async function deviceFlow(cfg: Config, p: Provider, log: (m: string) => void): Promise<Tokens> {
  if (!p.meta.device_authorization_endpoint) throw fail("The identity provider does not support the device code flow", ["Run `kargo-axi login` without --device-code"]);
  const d = await postForm(cfg, p.meta.device_authorization_endpoint, { client_id: p.clientId, scope: p.scope });
  if (d.status !== 200) throw fail(`Device authorization failed: HTTP ${d.status}: ${d.message}`);
  const info = d.data as Record<string, any>;
  log(`Open ${info.verification_uri_complete ?? info.verification_uri} on any device and ${info.verification_uri_complete ? "confirm" : "enter"} the code ${info.user_code}`);
  let interval: number = info.interval ?? 5;
  const deadline = Date.now() + (info.expires_in ?? 300) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    const r = await postForm(cfg, p.meta.token_endpoint, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: info.device_code, client_id: p.clientId });
    if (r.status === 200) return r.data;
    if (r.data.error === "slow_down") interval += 5;
    else if (r.data.error !== "authorization_pending") throw fail(`Device login failed: ${r.message}`);
  }
  throw fail("The device code expired before the login finished");
}
