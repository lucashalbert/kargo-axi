import { AxiError, installSessionStartHooks, runAxiCli, sessionStartHookStatus, type InstallSessionStartHooksOptions } from "axi-sdk-js";
import { loadConfig } from "./config.js";
import { callCommand, homeCommand, loginCommand, logoutCommand, lsCommand } from "./run.js";
import { VERBS } from "./schema.js";
import { VERSION } from "./version.js";

export const DESCRIPTION = "Agent ergonomic CLI for the Kargo API (paths, methods and parameters from the OpenAPI spec). Prefer this over raw curl or the kargo CLI.";

export const TOP_HELP = `usage: kargo-axi [command] [args] [flags]
commands[10]:
  (none)=dashboard, get <path>, create <path>, set <path>, patch <path>, delete <path>, ls [path], login, logout, setup hooks
verbs: get=GET, create=POST, set=PUT, patch=PATCH, delete=DELETE (all but get change the server: they need --confirm; preview with --dry-run)
flags[10]:
  --<param> <value> (path placeholders and query parameters), --body <json|@file>, --<field> <value> (body fields), -n/--dry-run, --confirm, --fields a,b.c|all, --limit N, --full, --show-secrets, --timeout <seconds>
config (env or KEY=VALUE file):
  KARGO_URL, KARGO_TOKEN (or \`login\`), KARGO_PROJECT (default {project}), CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET (else cloudflared session), KARGO_CF_ACCESS=off, KARGO_CLOUDFLARED=<path>, KARGO_BROWSER, KARGO_ADMIN_PASSWORD, KARGO_INSECURE=1, KARGO_AXI_CONFIG (file)
examples:
  kargo-axi
  kargo-axi ls / --grep promot
  kargo-axi get /v1beta1/projects/{project}/freight --project demo
  kargo-axi create /v1beta1/projects/{project}/stages/{stage}/promotions --help
  kargo-axi create /v1beta1/projects/demo/stages/test/promotions --freightAlias <alias> --dry-run
`;

const HELP: Record<string, string> = {
  ls: `usage: kargo-axi ls [path] [--all] [--grep <text>]
Browse the bundled API spec offline: sub-paths of <path> (default /v1beta1) with the verbs each supports.
--all lists every nested endpoint; --grep filters nested endpoints by path, verb or summary.
examples:
  kargo-axi ls /v1beta1/projects/{project}
  kargo-axi ls / --grep credentials
`,
  login: `usage: kargo-axi login [--device-code] [--port <n>] [--browser <app|command>] [--no-browser] [--admin] [--insecure]
Log in through Kargo's OIDC provider (authorization code + PKCE); the token is cached mode 0600 and refreshed.
--device-code finishes on another device; --port fixes the callback port; --admin uses KARGO_ADMIN_PASSWORD.
--browser (or KARGO_BROWSER) picks who opens the URL: an app name on macOS, a command elsewhere.
examples:
  kargo-axi login
  kargo-axi login --device-code
`,
  logout: `usage: kargo-axi logout
Delete the cached login for KARGO_URL.
`,
  setup: `usage: kargo-axi setup hooks
Install or repair agent SessionStart hooks (Claude Code, Codex, OpenCode) so each session starts with the dashboard.
`,
};

type MainOptions = { argv?: string[]; stdout?: { write: (s: string) => unknown }; env?: NodeJS.ProcessEnv };

/** Install hooks and report what is actually present afterwards; never claims success it did not verify. */
export function setupHooks(options: InstallSessionStartHooksOptions = {}) {
  // Under npx the SDK would write a bare `kargo-axi` command that only exists inside this npx run.
  if (/[\\/]_npx[\\/]/.test(options.execPath ?? process.argv[1] ?? "")) {
    throw new AxiError("No hooks installed: running from the npx cache", "VALIDATION_ERROR", ["Run `npm i -g kargo-axi`, then `kargo-axi setup hooks`"]);
  }
  const errors: string[] = [];
  installSessionStartHooks({ ...options, onError: (m) => errors.push(m) });
  let status;
  try {
    status = sessionStartHookStatus(options);
  } catch {
    throw new AxiError("No hooks installed: not running from an installed kargo-axi binary", "VALIDATION_ERROR", ["Install kargo-axi globally, then run `kargo-axi setup hooks`"]);
  }
  const agents = { "Claude Code": status.claude, Codex: status.codex, OpenCode: status.opencode };
  const installed = Object.entries(agents).filter(([, a]) => a.installed).map(([n]) => n);
  if (errors.length || installed.length === 0) {
    throw new AxiError(`Hooks not fully installed${installed.length ? ` (installed: ${installed.join(", ")})` : ""}`, "RUNTIME_ERROR", errors.length ? errors : ["No agent hook was written"]);
  }
  return { hooks: `installed (${installed.join(", ")})`, help: ["Restart your agent session to get the dashboard at start"] };
}

export async function main(options: MainOptions = {}): Promise<void> {
  const cfg = () => loadConfig(options.env);
  const verbCmds = Object.fromEntries(Object.keys(VERBS).map((v) => [v, (args: string[]) => callCommand(v, args, cfg())]));
  await runAxiCli({
    ...(options.argv ? { argv: options.argv } : {}),
    ...(options.stdout ? { stdout: options.stdout } : {}),
    description: DESCRIPTION,
    version: VERSION,
    topLevelHelp: TOP_HELP,
    home: () => homeCommand(cfg()),
    getCommandHelp: (c) => HELP[c],
    commands: {
      ...verbCmds,
      ls: (args) => lsCommand(args),
      login: (args) => loginCommand(args, cfg()),
      logout: (args) => logoutCommand(args, cfg()),
      setup: (args) => {
        if (args.length !== 1 || args[0] !== "hooks") throw new AxiError("Unknown setup action", "VALIDATION_ERROR", ["Run `kargo-axi setup hooks`"]);
        return setupHooks();
      },
    },
  });
}
