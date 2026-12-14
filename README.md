# kargo-axi

Agent-ergonomic ([AXI](https://github.com/kunchenguid/axi)) CLI for the [Kargo API](https://docs.kargo.io/api-docs). One generic engine builds the command tree from the bundled OpenAPI spec: every documented path and method (GET, POST, PUT, PATCH, DELETE). Output is [TOON](https://toonformat.dev/).

## Install

```sh
npx -y kargo-axi            # run without installing
npm i -g kargo-axi          # or install; the examples below assume this
```

Agent integration (pick either): `kargo-axi setup hooks` (session-start dashboard for Claude Code, Codex, OpenCode; needs the global install) or `npx skills add lucashalbert/kargo-axi --skill kargo-axi`.

## Configure

Environment variables, or `KEY=VALUE` lines in `~/.config/kargo-axi/config` (or the file named by `KARGO_AXI_CONFIG`; keep it mode 0600). Environment wins.

| Variable | Meaning |
| --- | --- |
| `KARGO_URL` | Kargo API base URL, such as `https://kargo.example.com` |
| `KARGO_TOKEN` | Bearer token (wins over a cached login) |
| `KARGO_PROJECT` | Default for the `{project}` path segment |
| `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` | Cloudflare Access service token |
| `KARGO_CF_ACCESS` | `off` to never ask `cloudflared` for a session |
| `KARGO_CLOUDFLARED` | Path to `cloudflared` when it is not on `PATH` |
| `KARGO_BROWSER` | Browser for `login` instead of the system default: app name on macOS (`Brave Browser`), command on Linux/Windows (`brave-browser`) |
| `KARGO_ADMIN_PASSWORD` | For `kargo-axi login --admin` |
| `KARGO_INSECURE` | `1` to skip TLS verification of `KARGO_URL` (or `--insecure`); prefer `NODE_EXTRA_CA_CERTS=<ca.pem>` |

## Cloudflare Access

- **No Cloudflare**: nothing to set.
- **Service token**: set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`; the Access application needs a *Service Auth* policy for it.
- **Your SSO session**: install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and run `cloudflared access login https://kargo.example.com`. kargo-axi reads the token with `cloudflared access token`; when it is missing or expired the error prints that login command. `cloudflared` has no browser setting and opens the default one; to use another, paste the URL it prints into it.

These headers go only to the `KARGO_URL` origin.

## Kargo login

```sh
kargo-axi login                 # OIDC authorization code + PKCE, loopback redirect
kargo-axi login --browser "Brave Browser"   # or KARGO_BROWSER
kargo-axi login --device-code   # if the identity provider supports it
kargo-axi login --admin         # admin account, password from KARGO_ADMIN_PASSWORD
kargo-axi logout
```

Same flow as `kargo login --sso`: the issuer, client id and scopes come from the server's public config, and the redirect is `http://localhost:<port>/auth/callback` (`--port` to fix it, `--no-browser` to only print the URL). The token is cached in `~/.config/kargo-axi/token.json` (mode 0600) and refreshed when the provider issues refresh tokens. Or skip all of it with `KARGO_TOKEN`.

## Use

```sh
kargo-axi                                                              # dashboard: server, auth, projects
kargo-axi ls / --grep promot                                           # search the API (offline)
kargo-axi get /v1beta1/projects/{project}/stages --project demo
kargo-axi get /v1beta1/projects/demo/freight --fields name,alias,origin.name
kargo-axi get /v1beta1/projects/demo/stages --watch --timeout 60
kargo-axi create /v1beta1/projects/demo/stages/test/promotions --help
kargo-axi create /v1beta1/projects/demo/stages/test/promotions --freightAlias green-frog --dry-run
kargo-axi create /v1beta1/projects/demo/stages/test/promotions --freightAlias green-frog --confirm
kargo-axi create /v1beta1/resources --body @manifests.yaml --confirm
```

- Verbs: `get`=GET, `create`=POST, `set`=PUT, `patch`=PATCH, `delete`=DELETE. All but `get` exit 2 without `--confirm`; `-n`/`--dry-run` prints the request and sends nothing.
- Path placeholders are flags (`--stage test`) or part of the path. Query parameters are typed flags; repeat one for a list.
- Bodies: `--body <json|@file>` (manifests: YAML or JSON). Documented body properties are flags too, merged over `--body`; objects and arrays take JSON.
- `/v1beta1/resources` writes list what changed (`--full` for the manifests). Creating an API token prints it decoded, once.
- Lists show up to 4 columns; `--fields a,b.c|all`, `--limit N` (default 100, `0` = all), `--full`.
- Secret values are masked in output; `--show-secrets` reveals them (required to create an API token, which is returned once). `--dry-run` always masks.
- Streams (`--watch`, AnalysisRun logs) stop after `--timeout` seconds (default 30); watch also stops after `--limit` events, logs keep the last `--limit` lines.
- Deleting something already gone exits 0 as a `no-op`. Usage errors exit 2, API errors exit 1.

## API spec

`src/apidoc.json` is generated from <https://docs.kargo.io/swagger.json>; refresh with `npm run update-schema [-- <url-or-file>]`.

Known gaps:

- `watch` is not in the spec; it is added by the refresh script from the server source.
- Routes that exist only on Kargo's `main` branch (Target writes, target statuses, promotion rollouts) are not in the published spec, so they are not available yet.
- The spec marks no body properties as required and gives no schema for Role bodies (`--body` only); the server validates those.
- The legacy Connect/gRPC-web API is not covered.

## Development

```sh
npm install
npm run lint
npm test                      # fake Kargo, fake OIDC issuer, fake cloudflared
npm run build:skill           # -- --check in CI
KARGO_LIVE=1 KARGO_URL=<url> KARGO_ADMIN_PASSWORD=<pw> npm test -- live   # disposable Kargo only; setup in test/live.test.ts
```

MIT
