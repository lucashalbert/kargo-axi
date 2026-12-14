// Opt-in, against a DISPOSABLE Kargo only (it creates and deletes a project):
//   KARGO_LIVE=1 KARGO_URL=... KARGO_ADMIN_PASSWORD=... npm test -- live
// The chart's Dex needs a `mockCallback` connector whose user (kilgore@kilgore.trout) is a Kargo admin.
// KARGO_LIVE_PROXY_PORT=<p> puts a Cloudflare-Access-like proxy in front; set the chart's api.host to localhost:<p>.
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { baseEnv, fakeCloudflared, jwt, run } from "./helpers.js";

const live = process.env.KARGO_LIVE === "1";
const port = Number(process.env.KARGO_LIVE_PROXY_PORT || 0);
const PROJECT = `axi-live-${Date.now()}`;
const P = "/v1beta1/projects/{project}";
const CF = { id: "live.access", secret: "live-cf-secret", session: "aaa.bbb.ccc" };
const cfHeaders: Record<string, string> = port ? { "cf-access-client-id": CF.id, "cf-access-client-secret": CF.secret } : {};

const MANIFESTS = `apiVersion: kargo.akuity.io/v1alpha1
kind: Project
metadata: {name: ${PROJECT}}
---
apiVersion: kargo.akuity.io/v1alpha1
kind: Warehouse
metadata: {name: nginx, namespace: ${PROJECT}}
spec:
  subscriptions:
  - image: {repoURL: public.ecr.aws/nginx/nginx, imageSelectionStrategy: SemVer, constraint: ^1.26.0, discoveryLimit: 2}
---
apiVersion: kargo.akuity.io/v1alpha1
kind: Stage
metadata: {name: test, namespace: ${PROJECT}}
spec:
  requestedFreight:
  - {origin: {kind: Warehouse, name: nginx}, sources: {direct: true}}
  promotionTemplate:
    spec:
      steps:
      - {uses: compose-output, config: {ok: "yes"}}
`;

async function until(what: () => Promise<string>, pattern: RegExp): Promise<string> {
  for (let i = 0; ; i++) {
    const out = await what();
    if (pattern.test(out)) return out;
    if (i === 60) throw new Error(`timed out waiting for ${pattern}: ${out}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Play the browser: follow redirects and submit Dex's forms until `done` matches the next URL or page. */
async function browse(url: string, done: (url: string, page: string) => boolean): Promise<string> {
  let init: RequestInit = {};
  for (let i = 0; i < 15; i++) {
    const res = await fetch(url, { ...init, redirect: "manual", headers: { ...cfHeaders, ...(init.headers as object) } });
    const location = res.headers.get("location");
    const page = location ? "" : await res.text();
    if (location) [url, init] = [new URL(location, url).toString(), {}];
    if (done(url, page)) return url;
    if (location) continue;
    const action = /<form[^>]*action="([^"]+)"/.exec(page)?.[1];
    if (!action) throw new Error(`stuck at ${url} (HTTP ${res.status}): ${page.slice(0, 300)}`);
    const fields = [...page.matchAll(/<input[^>]*name="([^"]+)"[^>]*?(?:value="([^"]*)")?[^>]*>/g)].map((m): [string, string] => [m[1], m[2] ?? ""]);
    const code = new URL(url).searchParams.get("user_code");
    url = new URL(action.replaceAll("&amp;", "&"), url).toString();
    init = { method: "POST", body: new URLSearchParams(fields.map(([k, v]) => [k, k === "user_code" && code ? code : v])) };
  }
  throw new Error(`too many redirects at ${url}`);
}

describe.skipIf(!live)("live Kargo", { timeout: 180_000 }, () => {
  const target = process.env.KARGO_URL!;
  const url = port ? `http://localhost:${port}` : target;
  const home = baseEnv().XDG_CONFIG_HOME;
  const env: Record<string, string> = {
    XDG_CONFIG_HOME: home,
    KARGO_URL: url,
    KARGO_PROJECT: PROJECT,
    ...(port ? { CF_ACCESS_CLIENT_ID: CF.id, CF_ACCESS_CLIENT_SECRET: CF.secret } : {}),
  };
  const token = () => JSON.parse(readFileSync(join(home, "kargo-axi", "token.json"), "utf8"));
  const ok = async (argv: string[], e = env) => {
    const { out, code } = await run(argv, e);
    expect(code, `${argv.join(" ")}: ${out}`).toBe(0);
    return out;
  };
  let proxy: http.Server | undefined;

  beforeAll(async () => {
    if (!port) return;
    proxy = http.createServer((req, res) => {
      const service = req.headers["cf-access-client-id"] === CF.id && req.headers["cf-access-client-secret"] === CF.secret;
      if (!service && req.headers["cf-access-token"] !== CF.session) {
        res.writeHead(302, { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" }).end();
        return;
      }
      const up = http.request(new URL(req.url!, target), { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      });
      res.on("close", () => up.destroy());
      req.pipe(up);
    });
    await new Promise<void>((r) => proxy!.listen(port, r));
  });

  afterAll(async () => {
    await run(["delete", "/v1beta1/projects/{project}", "--confirm"], { ...env, KARGO_ADMIN_PASSWORD: process.env.KARGO_ADMIN_PASSWORD! });
    proxy?.closeAllConnections();
    proxy?.close();
  });

  it("logs in as admin, then reads, previews, promotes, watches and deletes", async () => {
    await ok(["login", "--admin"], { ...env, KARGO_ADMIN_PASSWORD: process.env.KARGO_ADMIN_PASSWORD! });
    expect(await ok(["create", "/v1beta1/resources", "--body", MANIFESTS, "--confirm"])).toContain("created,Stage,test");
    const freight = await until(() => ok(["get", `${P}/freight`, "--fields", "name,alias"]), /[0-9a-f]{40},/);
    const alias = /[0-9a-f]{40},([\w-]+)/.exec(freight)![1];
    const promote = ["create", `${P}/stages/{stage}/promotions`, "--stage", "test", "--freightAlias", alias];
    await ok([...promote, "--dry-run"]);
    expect(await ok(["get", `${P}/promotions`])).toContain("0 results");
    await ok([...promote, "--confirm"]);
    await until(() => ok(["get", `${P}/promotions`]), /Succeeded/);
    expect(await ok(["get", `${P}/stages`, "--watch", "--limit", "1"])).toContain("ADDED,test");
    await ok(["create", `${P}/warehouses/nginx/refresh`, "--confirm"]);
    await ok(["create", `${P}/configmaps`, "--name", "c", "--data", '{"a":"1"}', "--confirm"]);
    await ok(["patch", `${P}/configmaps/c`, "--data", '{"b":"2"}', "--confirm"]);
    await ok(["delete", `${P}/configmaps/c`, "--confirm"]);
    expect(await ok(["delete", `${P}/configmaps/c`, "--confirm"])).toContain("no-op");
    await ok(["delete", `${P}/stages/test`, "--confirm"]);
  });

  it("works with a freshly minted API token as KARGO_TOKEN", async () => {
    const out = await ok(["create", `${P}/roles/kargo-viewer/api-tokens`, "--name", "live", "--confirm", "--show-secrets"]);
    const minted = /token: "?([\w-]+\.[\w-]+\.[\w-]+)/.exec(out)![1];
    expect(await ok(["get", `${P}/warehouses`], { ...env, XDG_CONFIG_HOME: baseEnv().XDG_CONFIG_HOME, KARGO_TOKEN: minted })).toContain("nginx");
    expect((await run(["get", `${P}/warehouses`], { ...env, KARGO_TOKEN: "bogus" })).code).toBe(1);
  });

  it.skipIf(!port)("passes Cloudflare Access with a cloudflared session and explains a block", async () => {
    const session = { ...env, CF_ACCESS_CLIENT_ID: "", CF_ACCESS_CLIENT_SECRET: "" };
    await ok(["get", "/v1beta1/projects"], { ...session, PATH: fakeCloudflared(CF.session) });
    const blocked = await run(["get", "/v1beta1/projects"], { ...session, PATH: fakeCloudflared() });
    expect(blocked.out).toContain(`cloudflared access login ${url}`);
  });

  it("OIDC authorization code + PKCE, then refresh", async () => {
    const cfg = loadConfig({ ...env, PATH: "/nonexistent" });
    let seen!: Promise<unknown>;
    const done = login(cfg, {
      browser: false,
      log: (m) => {
        seen = browse(/http\S+/.exec(m)![0], (u) => u.includes("/auth/callback?")).then((u) => fetch(u));
      },
    });
    const first = await done;
    await seen;
    expect(first.refreshToken).toBeTruthy();
    await ok(["get", "/v1beta1/projects"]);
    writeFileSync(join(home, "kargo-axi", "token.json"), JSON.stringify({ ...first, idToken: jwt({ exp: 1 }) }));
    await ok(["get", "/v1beta1/projects"]);
    expect(token().idToken).not.toBe(jwt({ exp: 1 }));
  });

  it("OIDC device code flow", async () => {
    await ok(["logout"]);
    let seen!: Promise<unknown>;
    await login(loadConfig({ ...env, PATH: "/nonexistent" }), {
      deviceCode: true,
      log: (m) => {
        seen = browse(/http\S+/.exec(m)![0], (_, page) => /successful/i.test(page));
      },
    });
    await seen;
    await ok(["get", "/v1beta1/projects"]);
  });
});
