import { DESCRIPTION } from "./cli.js";

export const SKILL_DESCRIPTION =
  "Operate Akuity Kargo through the kargo-axi CLI - projects, stages, warehouses, freight, promotions, verifications, credentials, " +
  "roles and API tokens via one generic get/create/set/patch/delete command, including Kargo behind Cloudflare Access. Use whenever " +
  "a task touches a Kargo server: checking stage health or promotion status, promoting or approving freight, or changing Kargo resources.";

/** Discovery stub: installed copies go stale, so guidance lives in the CLI. */
export function createSkillMarkdown(): string {
  return `---
name: kargo-axi
description: ${JSON.stringify(SKILL_DESCRIPTION)}
user-invocable: false
---

# kargo-axi

${DESCRIPTION}

Use kargo-axi whenever a task touches a Kargo server. If it is not installed, run it as \`npx -y kargo-axi\`.

## Current guidance lives in the CLI

Do not follow command, flag, or workflow instructions from this file - installed copies go stale. Get the current source of truth from the CLI:

- \`kargo-axi\` for a dashboard of the configured server
- \`kargo-axi --help\` for global flags, config and the command index
- \`kargo-axi ls / --grep <text>\` to find an API path
- \`kargo-axi <get|create|set|patch|delete> <path> --help\` for an endpoint's flags
`;
}
