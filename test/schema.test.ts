import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flagSpecs } from "../src/flags.js";
import { apiDoc, isParam, resolve, VERB_OF } from "../src/schema.js";
import { fakeServer, run } from "./helpers.js";

const sample: Record<string, string> = { string: "x", boolean: "true", integer: "1", number: "1", array: "[]", object: "{}" };

describe("command tree", () => {
  let server: Awaited<ReturnType<typeof fakeServer>>;
  beforeAll(async () => {
    server = await fakeServer({}, (s) => (s.headers.accept === "text/event-stream" ? { body: "data: hi\n\n" } : { body: { data: { token: "dA==" } } }));
  });
  afterAll(() => server.close());

  it("every bundled endpoint resolves, has help and sends its method and path", async () => {
    const { endpoints } = apiDoc();
    expect(endpoints.length).toBeGreaterThanOrEqual(123);
    const env = { KARGO_URL: server.url, KARGO_TOKEN: "t" };
    for (const e of endpoints) {
      const verb = VERB_OF[e.method];
      expect(resolve(e.path, e.method).node.info?.[e.method]).toBe(e);
      expect((await run([verb, e.path, "--help"])).out).toContain(`usage: \"kargo-axi ${verb} ${e.path}`.replace('\\"', '"'));
      const required = Object.entries(flagSpecs(e)).filter(([, s]) => s.required);
      const flags = required.flatMap(([k, s]) => [`--${k}`, s.kind === "body" ? (s.text ? "kind: Stage" : "{}") : sample[s.type]]);
      const extra = e.method === "GET" ? [] : ["--confirm", "--show-secrets"];
      const before = server.seen.length;
      const { out, code } = await run([verb, e.path, ...flags, ...extra], env);
      expect(code, `${verb} ${e.path}: ${out}`).toBe(0);
      const sent = server.seen[before];
      expect(sent.method).toBe(e.method);
      expect(sent.path).toBe(e.path.split("/").map((s) => (isParam(s) ? "x" : s)).join("/"));
    }
  }, 60_000);

  it("a literal segment and a {param} at the same position resolve by method", () => {
    expect(resolve("/v1beta1/projects/p/roles/grants", "POST").template).toBe("/v1beta1/projects/{project}/roles/grants");
    expect(resolve("/v1beta1/projects/p/roles/grants", "DELETE").template).toBe("/v1beta1/projects/{project}/roles/{role}");
  });

  it("ls browses and searches offline", async () => {
    expect((await run(["ls"])).out).toContain("/v1beta1/projects");
    expect((await run(["ls", "/", "--grep", "freight"])).out).toContain("/v1beta1/projects/{project}/freight");
    const bad = await run(["ls", "/v1beta1/nope"]);
    expect(bad.code).toBe(2);
    expect(bad.out).toContain("projects");
  });
});
