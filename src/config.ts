import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";

export type Config = {
  url?: string;
  /** Default for the {project} path segment. */
  project?: string;
  /** Static bearer token (wins over the cached login). */
  token?: string;
  adminPassword?: string;
  cfId?: string;
  cfSecret?: string;
  /** Ask `cloudflared` for the user's Access session when no service token is set. */
  cloudflared: boolean;
  /** The `cloudflared` binary, for when it is not on PATH. */
  cloudflaredBin: string;
  insecure: boolean;
  /** Opens the OIDC login instead of the system default: an app name on macOS, a command elsewhere. */
  browser?: string;
  /** Directory holding the config file and the cached login. */
  dir: string;
  env: NodeJS.ProcessEnv;
};

export const CONFIG_HELP = [
  "Set KARGO_URL, then either KARGO_TOKEN or run `kargo-axi login`",
  "Behind Cloudflare Access: set CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET, or run `cloudflared access login <KARGO_URL>`",
  "Variables may also be KEY=VALUE lines in ~/.config/kargo-axi/config (override with KARGO_AXI_CONFIG=<file>)",
];

function readEnvFile(file: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** Environment variables override the config file; empty values count as unset. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dir = join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "kargo-axi");
  const merged = { ...readEnvFile(env.KARGO_AXI_CONFIG || join(dir, "config")), ...env };
  const e = (k: string) => merged[k] || undefined;
  const url = e("KARGO_URL")?.replace(/\/+$/, "");
  if (url && !/^https?:\/\/[^/]/.test(url)) throw new AxiError("KARGO_URL must start with https:// (or http://)", "CONFIG_ERROR");
  const [cfId, cfSecret] = [e("CF_ACCESS_CLIENT_ID"), e("CF_ACCESS_CLIENT_SECRET")];
  if (!cfId !== !cfSecret) throw new AxiError("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither", "CONFIG_ERROR");
  return {
    url,
    project: e("KARGO_PROJECT"),
    token: e("KARGO_TOKEN")?.replace(/^Bearer\s+/i, ""),
    adminPassword: e("KARGO_ADMIN_PASSWORD"),
    cfId,
    cfSecret,
    cloudflared: !/^(off|0|false|no)$/i.test(e("KARGO_CF_ACCESS") ?? ""),
    cloudflaredBin: e("KARGO_CLOUDFLARED") ?? "cloudflared",
    insecure: /^(1|true|yes)$/i.test(e("KARGO_INSECURE") ?? ""),
    browser: e("KARGO_BROWSER"),
    dir,
    env,
  };
}
