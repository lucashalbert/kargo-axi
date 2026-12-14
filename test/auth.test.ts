import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bearer, login } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { baseEnv, fakeBrowser, fakeCloudflared, fakeServer, jwt, run } from "./helpers.js";

const later = () => Math.floor(Date.now() / 1000) + 3600;
const projects = () => ({ body: { items: [], total: 0 } });

describe("Cloudflare Access", () => {
  let server: Awaited<ReturnType<typeof fakeServer>>;
  beforeAll(async () => {
    server = await fakeServer({ "GET /v1beta1/projects": projects });
  });
  afterAll(() => server.close());
  const env = () => ({ KARGO_URL: server.url, KARGO_TOKEN: "t" });
  const get = async (extra: Record<string, string>) => {
    const r = await run(["get", "/v1beta1/projects"], { ...env(), ...extra });
    return { ...r, headers: server.seen.at(-1)!.headers };
  };

  it("sends a service token and prefers it over cloudflared", async () => {
    const { headers } = await get({ CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "cfs", PATH: fakeCloudflared("a.b.c") });
    expect(headers["cf-access-client-id"]).toBe("id.access");
    expect(headers["cf-access-client-secret"]).toBe("cfs");
    expect(headers["cf-access-token"]).toBeUndefined();
    expect(headers.authorization).toBe("Bearer t");
  });

  it("sends the cloudflared session token, unless switched off", async () => {
    const PATH = fakeCloudflared("a.b.c");
    expect((await get({ PATH })).headers["cf-access-token"]).toBe("a.b.c");
    expect((await get({ PATH, KARGO_CF_ACCESS: "off" })).headers["cf-access-token"]).toBeUndefined();
  });

  it("runs the cloudflared named by KARGO_CLOUDFLARED when PATH has none", async () => {
    const { headers } = await get({ KARGO_CLOUDFLARED: join(fakeCloudflared("a.b.c"), "cloudflared") });
    expect(headers["cf-access-token"]).toBe("a.b.c");
  });

  it("works with no cloudflared and no session", async () => {
    for (const PATH of ["/nonexistent", fakeCloudflared()]) {
      const r = await get({ PATH });
      expect(r.code).toBe(0);
      expect(r.headers["cf-access-token"]).toBeUndefined();
    }
  });

  it("rejects half a service token", async () => {
    const { code, out } = await run(["get", "/v1beta1/projects"], { ...env(), CF_ACCESS_CLIENT_ID: "x" });
    expect([code, out]).toEqual([1, expect.stringContaining("CF_ACCESS_CLIENT_SECRET")]);
  });

  it("explains an Access block with the exact login command", async () => {
    const blocked = await fakeServer({}, () => ({ status: 302, headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" } }));
    for (const argv of [["get", "/v1beta1/projects"], ["get", "/v1beta1/projects/p/analysis-runs/a/logs"]]) {
      const { out } = await run(argv, { KARGO_URL: blocked.url, KARGO_TOKEN: "t", PATH: fakeCloudflared() });
      expect(out).toContain("Blocked by Cloudflare Access");
      expect(out).toContain(`cloudflared access login ${blocked.url}`);
    }
    const service = await run(["get", "/v1beta1/projects"], { KARGO_URL: blocked.url, KARGO_TOKEN: "t", CF_ACCESS_CLIENT_ID: "i", CF_ACCESS_CLIENT_SECRET: "topsecret" });
    expect(service.out).toContain("service token");
    expect(service.out).not.toContain("topsecret");
    await blocked.close();
  });
});

describe("Kargo login", () => {
  let server: Awaited<ReturnType<typeof fakeServer>>;
  let device = true;
  let polls = 0;
  const id = jwt({ exp: later(), n: 1 });
  const refreshed = jwt({ exp: later(), n: 2 });
  beforeAll(async () => {
    server = await fakeServer({
      "GET /v1beta1/system/public-server-config": () => ({ body: { oidcConfig: { issuerUrl: `${server.url}/dex`, clientId: "web", cliClientId: "cli", scopes: ["openid", "groups"] } } }),
      "GET /dex/.well-known/openid-configuration": () => ({
        body: {
          issuer: `${server.url}/dex`,
          authorization_endpoint: `${server.url}/dex/auth`,
          token_endpoint: `${server.url}/dex/token`,
          scopes_supported: ["openid", "offline_access"],
          ...(device ? { device_authorization_endpoint: `${server.url}/dex/device` } : {}),
        },
      }),
      "POST /dex/device": () => ({ body: { device_code: "dc", user_code: "AB-CD", verification_uri: `${server.url}/verify`, interval: 0, expires_in: 5 } }),
      "POST /dex/token": (s) => {
        const form = new URLSearchParams(s.body);
        if (form.get("grant_type")!.endsWith("device_code") && polls++ === 0) return { status: 400, body: { error: "authorization_pending" } };
        return { body: { id_token: form.get("grant_type") === "refresh_token" ? refreshed : id, refresh_token: "rt" } };
      },
      "POST /v1beta1/login": (s) => (s.headers.authorization === "Bearer pw" ? { body: { idToken: id } } : { status: 403, body: { error: "invalid password" } }),
      "GET /v1beta1/projects": projects,
    });
  });
  afterAll(() => server.close());
  const env = (extra: Record<string, string> = {}): Record<string, string> => ({ ...baseEnv(), KARGO_URL: server.url, ...extra });
  const tokenFile = (e: Record<string, string>) => join(e.XDG_CONFIG_HOME, "kargo-axi", "token.json");

  it("authorization code + PKCE over a loopback redirect, cached 0600", async () => {
    const e = env();
    let auth!: URL;
    const done = login(loadConfig(e), {
      browser: false,
      log: (m) => {
        auth = new URL(m.match(/http\S+/)![0]);
        const back = auth.searchParams.get("redirect_uri")!;
        // A callback with the wrong state is ignored; the right one completes the login.
        void fetch(`${back}?code=evil&state=nope`).then(() => fetch(`${back}?code=good&state=${auth.searchParams.get("state")}`));
      },
    });
    expect((await done).idToken).toBe(id);
    expect(auth.searchParams.get("client_id")).toBe("cli");
    expect(auth.searchParams.get("scope")).toBe("openid groups offline_access");
    expect(auth.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/);
    const form = new URLSearchParams(server.seen.filter((s) => s.path === "/dex/token").at(-1)!.body);
    expect(form.get("code")).toBe("good");
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(auth.searchParams.get("code_challenge"));
    expect(statSync(tokenFile(e)).mode & 0o777).toBe(0o600);
    expect(await bearer(loadConfig(e))).toBe(id);
    // Another server never gets this token.
    await expect(bearer(loadConfig({ ...e, KARGO_URL: "http://127.0.0.1:1" }))).rejects.toThrow("Not logged in");
  });

  it("opens the chosen browser with the URL as one argument; --browser beats KARGO_BROWSER", async () => {
    const [envBrowser, flagBrowser] = [fakeBrowser(), fakeBrowser()];
    const e = env({ KARGO_BROWSER: envBrowser.bin, PATH: envBrowser.dir });
    for (const [argv, b] of [[["login"], envBrowser], [["login", "--browser", flagBrowser.bin], flagBrowser]] as const) {
      // macOS launches `open -a <app> <url>` from PATH; elsewhere the command itself gets the URL.
      const done = run([...argv], { ...e, PATH: b.dir });
      const args = await b.args();
      expect(args.slice(0, -1)).toEqual(process.platform === "darwin" ? ["-a", b.bin] : []);
      const auth = new URL(args.at(-1)!);
      await fetch(`${auth.searchParams.get("redirect_uri")}?code=good&state=${auth.searchParams.get("state")}`);
      expect((await done).code).toBe(0);
    }
  });

  it("says so, with the URL already printed, when the chosen browser fails", async () => {
    const b = fakeBrowser(1);
    const lines: string[] = [];
    const done = login(loadConfig(env({ KARGO_BROWSER: b.bin, PATH: b.dir })), { log: (m) => lines.push(m) });
    const auth = new URL((await b.args()).at(-1)!);
    await vi.waitFor(() => expect(lines.join("\n")).toContain(`Could not open ${b.bin}`));
    expect(lines[0]).toContain(auth.toString());
    await fetch(`${auth.searchParams.get("redirect_uri")}?code=good&state=${auth.searchParams.get("state")}`);
    await done;
  });

  it("device code flow, then logout", async () => {
    const e = env();
    const { code, out } = await run(["login", "--device-code"], e);
    expect([code, polls]).toEqual([0, 2]);
    expect(out).not.toContain(id);
    expect((await run(["logout"], e)).out).toContain("removed");
    expect((await run(["logout"], e)).out).toContain("no-op");
    device = false;
    expect((await run(["login", "--device-code"], e)).out).toContain("does not support the device code flow");
    device = true;
  });

  it("refreshes an expired token and says when it cannot", async () => {
    const e = env();
    const stale = { url: server.url, idToken: jwt({ exp: 1 }), refreshToken: "rt", tokenEndpoint: `${server.url}/dex/token`, clientId: "cli" };
    mkdirSync(join(e.XDG_CONFIG_HOME, "kargo-axi"));
    writeFileSync(tokenFile(e), JSON.stringify(stale));
    expect((await run(["get", "/v1beta1/projects"], e)).code).toBe(0);
    expect(server.seen.at(-1)!.headers.authorization).toBe(`Bearer ${refreshed}`);
    expect(JSON.parse(readFileSync(tokenFile(e), "utf8")).idToken).toBe(refreshed);
    writeFileSync(tokenFile(e), JSON.stringify({ url: server.url, idToken: jwt({ exp: 1 }) }));
    expect((await run(["get", "/v1beta1/projects"], e)).out).toContain("kargo-axi login");
  });

  it("admin login uses KARGO_ADMIN_PASSWORD and never prints it", async () => {
    expect((await run(["login", "--admin"], env({ KARGO_ADMIN_PASSWORD: "pw" }))).code).toBe(0);
    const bad = await run(["login", "--admin"], env({ KARGO_ADMIN_PASSWORD: "wrong-pw" }));
    expect([bad.code, bad.out.includes("wrong-pw")]).toEqual([1, false]);
  });
});
