import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";

export type Seen = { method: string; url: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; hang?: boolean };
type Handler = (seen: Seen) => Reply;

/** Fake server: routes are "METHOD /path" (query ignored); unmatched routes answer `fallback` or 404. Records every request. */
export async function fakeServer(routes: Record<string, Handler> = {}, fallback?: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url!;
      const s: Seen = { method: req.method!, url, path: url.split("?")[0], headers: req.headers, body };
      seen.push(s);
      const out = (routes[`${s.method} ${s.path}`] ?? fallback ?? (() => ({ status: 404, body: { error: "not found" } })))(s);
      res.statusCode = out.status ?? 200;
      for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
      const text = out.body === undefined ? "" : typeof out.body === "string" ? out.body : JSON.stringify(out.body);
      if (out.hang) res.write(text);
      else res.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export const tmp = () => mkdtempSync(join(tmpdir(), "kargo-axi-"));

/** A directory with a fake `cloudflared` that prints `token`, or fails like a missing session. */
export function fakeCloudflared(token?: string): string {
  const dir = tmp();
  const bin = join(dir, "cloudflared");
  writeFileSync(bin, token ? `#!/bin/sh\necho "${token}"\n` : "#!/bin/sh\necho 'Unable to find token for provided application.'\nexit 1\n");
  chmodSync(bin, 0o755);
  return dir;
}

/** A fake browser (also installed as `open`, for macOS) that records its arguments, one per line. */
export function fakeBrowser(exit = 0) {
  const dir = tmp();
  const out = join(dir, "args");
  for (const name of ["browser", "open"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s\\n' "$@" end > "${out}"\nexit ${exit}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const args = async () => {
    for (let i = 0; i < 200; i++) {
      try {
        const lines = readFileSync(out, "utf8").split("\n");
        if (lines.at(-2) === "end") return lines.slice(0, -2);
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the browser was not opened");
  };
  return { dir, bin: join(dir, "browser"), args };
}

export const jwt = (claims: object) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/** Isolated environment: no real config, login or cloudflared. */
export const baseEnv = (): Record<string, string> => ({ XDG_CONFIG_HOME: tmp(), PATH: "/nonexistent" });

/** Run the CLI in-process; returns stdout and exit code. */
export async function run(argv: string[], env: Record<string, string> = {}) {
  let out = "";
  process.exitCode = undefined;
  await main({ argv, stdout: { write: (s: string) => (out += s) }, env: { ...baseEnv(), ...env } });
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return { out, code };
}
