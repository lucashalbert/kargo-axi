import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeServer, run, tmp } from "./helpers.js";

const P = "/v1beta1/projects/{project}";
const stage = (name: string) => ({
  metadata: { name, namespace: "demo", creationTimestamp: "2026-01-01T00:00:00Z", managedFields: [{}] },
  spec: { requestedFreight: [] },
  status: { health: { status: "Healthy" }, conditions: [{ type: "Ready", status: "True" }] },
});
const MINTED = `new.${"x".repeat(900)}.token`;
const sse = (...events: string[]) => events.map((e) => `${e}\n\n`).join("");

describe("calls", () => {
  let server: Awaited<ReturnType<typeof fakeServer>>;
  let env: Record<string, string>;
  beforeAll(async () => {
    server = await fakeServer({
      "GET /v1beta1/projects": () => ({ body: { total: 7, items: [{ metadata: { name: "demo" }, status: { conditions: [{ type: "Ready", status: "True" }] } }] } }),
      "GET /v1beta1/projects/demo/stages": (s) =>
        s.url.includes("watch=true") ? { body: sse(`data: ${JSON.stringify({ type: "MODIFIED", object: stage("test") })}`), hang: true } : { body: { items: [stage("test"), stage("uat")] } },
      "GET /v1beta1/projects/demo/freight": () => ({ body: { groups: { "": { items: [{ metadata: { name: "abc" }, alias: "green-frog" }] } } } }),
      "GET /v1beta1/projects/demo/repo-credentials/r": () => ({ body: { kind: "Secret", metadata: { name: "r" }, data: { repoURL: "aHR0cA==", password: "aHVudGVyMg==" }, stringData: { other: "hunter2" } } }),
      "DELETE /v1beta1/projects/demo/stages/gone": () => ({ status: 404, body: { error: "stage not found" } }),
      "POST /v1beta1/resources": () => ({ status: 201, body: { results: [{ error: "already exists" }] } }),
      "POST /v1beta1/projects/demo/roles/r/api-tokens": () => ({ status: 201, body: { kind: "Secret", metadata: { name: "n" }, data: { token: Buffer.from(MINTED).toString("base64") } } }),
      "PUT /v1beta1/resources": () => ({ body: { results: [{ updatedResourceManifest: { kind: "Stage", metadata: { name: "test", namespace: "demo" }, spec: {} } }] } }),
      "GET /v1beta1/projects/demo/api-tokens": () => ({ body: { metadata: {}, items: null } }),
      "GET /v1beta1/projects/demo/api-tokens/n": () => ({ body: { metadata: { labels: { "kargo.akuity.io/api-token": "true" } } } }),
      "GET /v1beta1/projects/demo/analysis-runs/a/logs": () => ({ body: sse("data: hel", "data: lo\ndata: wor", "data: ld") }),
      "GET /v1beta1/projects/demo/warehouses": () => ({ status: 403, body: { error: "forbidden" } }),
    });
    env = { KARGO_URL: server.url, KARGO_TOKEN: "sekrit-token", KARGO_PROJECT: "demo" };
  });
  afterAll(() => server.close());

  it("home shows the projects and the server-side total", async () => {
    const { out } = await run([], env);
    expect(out).toContain("count: 1 of 7 total");
    expect(out).toContain("demo");
    expect(out).not.toContain("sekrit-token");
  });

  it("lists flatten Kubernetes objects; detail drops managedFields", async () => {
    const list = await run(["get", `${P}/stages`], env);
    expect(list.out).toContain("stages[2]{name,health,ready,created}");
    expect((await run(["get", `${P}/stages`, "--fields", "name,metadata.namespace"], env)).out).toContain("test,demo");
    expect((await run(["get", `${P}/stages`, "--fields", "all", "--limit", "1"], env)).out).toContain("1 of 2 total");
    expect((await run(["get", `${P}/stages`, "--fields", "all"], env)).out).not.toContain("managedFields");
    expect((await run(["get", `${P}/freight`], env)).out).toContain("abc,green-frog");
    expect(server.seen.at(-1)!.headers.authorization).toBe("Bearer sekrit-token");
  });

  it("masks secret values unless --show-secrets", async () => {
    const hidden = (await run(["get", `${P}/repo-credentials/r`], env)).out;
    expect(hidden).toContain("aHR0cA==");
    expect(hidden).not.toContain("aHVudGVyMg==");
    expect(hidden).not.toContain("hunter2");
    expect((await run(["get", `${P}/repo-credentials/r`, "--show-secrets"], env)).out).toContain("hunter2");
  });

  it("writes need --confirm; --dry-run sends nothing and masks", async () => {
    const before = server.seen.length;
    const args = ["create", `${P}/generic-credentials`, "--name", "g", "--data", '{"k":"hunter2"}'];
    const refused = await run(args, env);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("--confirm");
    const dry = await run([...args, "--dry-run"], env);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("<redacted>");
    expect(dry.out).not.toContain("hunter2");
    expect(dry.out).not.toContain("sekrit-token");
    const file = join(tmp(), "secret.yaml");
    writeFileSync(file, "kind: Secret\nstringData:\n  k: hunter2\n");
    expect((await run(["create", "/v1beta1/resources", "--body", `@${file}`, "-n"], env)).out).not.toContain("hunter2");
    expect(server.seen.length).toBe(before);
  });

  it("validates flags before sending", async () => {
    const before = server.seen.length;
    const cases: [string[], string][] = [
      [["get", `${P}/stages`, "--nope", "1"], "Valid flags"],
      [["get", `${P}/stages/{stage}`], "Missing required flag: --stage"],
      [["get", "/v1beta1/projects", "--pageSize", "two"], "expects an integer"],
      [["get", "/v1beta1/projects", "--mine=maybe"], "expects a boolean"],
      [["create", `${P}/configmaps`, "--confirm"], "Missing required flag: --body"],
      [["create", `${P}/configmaps`, "--data", "x", "-n"], "expects a JSON object"],
      [["create", `${P}/configmaps`, "--body", "{", "-n"], "not valid JSON"],
      [["delete", `${P}/stages/..`, "--confirm"], "cannot be"],
    ];
    for (const [argv, message] of cases) {
      const { out, code } = await run(argv, env);
      expect(code, out).toBe(2);
      expect(out).toContain(message);
    }
    expect(server.seen.length).toBe(before);
  });

  it("sends typed query and body values", async () => {
    await run(["get", `${P}/freight`, "--origins", "a", "--origins", "b", "--reverse"], env);
    expect(server.seen.at(-1)!.url).toBe("/v1beta1/projects/demo/freight?origins=a&origins=b&reverse=true");
    await run(["patch", `${P}/configmaps/c`, "--body", '{"description":"d"}', "--removeKeys", '["a"]', "--confirm"], env);
    expect(server.seen.at(-1)!.method).toBe("PATCH");
    expect(JSON.parse(server.seen.at(-1)!.body)).toEqual({ description: "d", removeKeys: ["a"] });
    await run(["delete", "/v1beta1/resources", "--body", "kind: Stage", "--confirm"], env);
    const del = server.seen.at(-1)!;
    expect([del.headers["content-type"], del.body]).toEqual(["text/plain", "kind: Stage"]);
  });

  it("delete of a missing object is a no-op; manifest failures and API errors are errors", async () => {
    const gone = await run(["delete", `${P}/stages/gone`, "--confirm"], env);
    expect([gone.code, gone.out]).toEqual([0, expect.stringContaining("no-op")]);
    const failed = await run(["create", "/v1beta1/resources", "--body", "kind: Stage", "--confirm"], env);
    expect([failed.code, failed.out]).toEqual([1, expect.stringContaining("already exists")]);
    const denied = await run(["get", `${P}/warehouses`], env);
    expect([denied.code, denied.out]).toEqual([1, expect.stringContaining("forbidden")]);
  });

  it("minting an API token requires --show-secrets", async () => {
    const argv = ["create", `${P}/roles/r/api-tokens`, "--name", "n", "--confirm"];
    const before = server.seen.length;
    expect((await run(argv, env)).code).toBe(2);
    expect(server.seen.length).toBe(before);
    expect((await run([...argv, "--show-secrets"], env)).out).toContain(MINTED);
  });

  it("summarizes applied manifests, empty Go lists and secret-named flags", async () => {
    expect((await run(["set", "/v1beta1/resources", "--body", "kind: Stage", "--confirm"], env)).out).toContain("updated,Stage,test,demo");
    expect((await run(["get", `${P}/api-tokens`], env)).out).toContain("0 results");
    expect((await run(["get", `${P}/api-tokens/n`], env)).out).toContain('api-token": "true"');
  });

  it("collects log chunks and watch events from SSE", async () => {
    const logs = await run(["get", `${P}/analysis-runs/a/logs`], env);
    expect(logs.out).toContain("hello\\nworld");
    const watched = await run(["get", `${P}/stages`, "--watch", "--limit", "1"], env);
    expect(watched.out).toContain("MODIFIED,test");
    expect(watched.out).toContain("at --limit 1");
    const timed = await run(["get", `${P}/stages`, "--watch", "--timeout", "1"], env);
    expect(timed.out).toContain("after --timeout 1s");
  });
});
