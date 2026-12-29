# SF Guardrail

## What It Does

SF Guardrail mediates protected files, dangerous shell commands, org-aware
Salesforce operations, and known high-value native-tool mutations before
execution. Every rule has one behavior: `off`, `confirm`, or `block`.

Rule families share the same Safety Kernel, human confirmation, headless
fail-closed behavior, session approval memory, and audit path:

- **Policies** protect files as no-access, read-only, or explicit no-op. They cover
  every file that a file tool call names, including the ones inside the text of an
  `edit`, a path list, and `.env:1-20`. They do not cover shell commands such as
  `cat .env`, or a search pattern that only happens to match, such as `**/.en*`.
- **Command gate** structurally matches dangerous commands, including commands
  later in shell chains and scripts.
- **Org-aware gate** applies production-level policy after resolving the target
  org type; unresolved targets fail closed. It covers `sf` data, deploy,
  anonymous Apex, package, agent, user-access, REST-write and GraphQL commands,
  including those behind assignments, wrappers such as `env` and `timeout`,
  `bash -c`, `direnv exec`, `op run --` and `ssh`, substitutions, multi-line
  scripts, and legacy `sfdx` ids. A command that names no org is judged by the
  default org and by any other target that may be in force:
  - an `SF_TARGET_ORG` or `sf config set` from earlier in the call or from an
    earlier tool call, until a call that succeeds clearly replaces or clears it;
  - an environment file that the command loads, as in `source prod.env`, or the
    `.envrc` that OMP loads for its directory;
  - the default org of another project that the command enters with `cd`;
  - the saved default, once a command clears the target that OMP was started with.

  It cannot see what a script file or a command assembled from variables will run.

- **Eval gate** reads each OMP `eval` cell and applies the command and org-aware
  rules to the commands it starts with `sh()`, `!cmd`, `subprocess`, `Bun.$` and
  similar. Each approval covers one run of the cell. A Salesforce command built at run
  time needs approval on production. It cannot see helpers defined in an earlier
  approved cell, script files, or direct HTTP calls.
- **Several commands in one call** are approved together. The prompt lists each
  risky command, a block rule wins, and a session approval covers only that exact
  set of commands.
- **Native-tool gate** classifies known durable mutations from Agent Script,
  SF Flow, Data 360, Apex, Slack, SOQL, and SF Browser surfaces.

Intent flags such as `allow_mutation`, `allow_confirmed`, or `mutation=true` aid
classification but never become approval.

## Target clarity

For Salesforce mutations, establish the intended destination and pass an explicit
`target_org` or `--target-org`. A configured default is not user intent; the agent
is instructed to ask when the destination remains unresolved. This guidance does
not replace Guardrail approval or change existing rule behaviors.

For matched org-sensitive shell operations and native mutations without an
already-attested target type, Guardrail re-reads saved configuration/auth facts
using the supplied workspace directory. It does not use the displayed default
snapshot or an old alias classification as current targeting authority. Failed
resolution stays fail-closed. This is local identity resolution, not a background
live check of every login, and it does not rewrite commands. A working directory or
file name that is computed at run time is not followed.

## Commands

- `/sf-guardrail` — open the Manager detail, or print status without UI.
- `/sf-guardrail list` — print active rules.
- `/sf-guardrail audit` — show up to 50 recent session decisions.
- `/sf-guardrail grants` — list legacy persisted grants if present.
- `/sf-guardrail settings` — open routine preferences.
- `/sf-guardrail aliases` — edit aliases that receive production-level policy.
- `/sf-guardrail forget` — clear current-branch session allowances and legacy
  project grants.

## Configuration

Bundled rules live in `SF_GUARDRAIL_DEFAULTS.json`. Routine global preferences
live under `sfPi.guardrail` in Pi settings and cover confirmation timeout,
protected aliases, Power Tool choices, and bundled-rule behavior.

Advanced custom patterns or full stable-id overrides live in
`<globalAgentDir>/sf-guardrail/rules.json`. Effective configuration resolves
bundled defaults, advanced overrides, then routine Pi settings. Project-local
weakening is not supported.

Process-level automation controls are explicit:

- `SF_GUARDRAIL_ALLOW_HEADLESS=1` allows otherwise confirmable headless calls
  with an audit warning.
- `SF_GUARDRAIL_OPERATOR_AUTO_APPROVE=allow-confirm-actions-for-this-process`
  auto-allows confirm-class decisions for that process.

Neither path bypasses hard blocks.

## Safety and Data Boundaries

- Interactive prompts require an explicit approval. Cancelling or letting the
  prompt expire blocks the action, even in a background job. Session approval
  is scoped to a Safety Envelope and survives resume/fork only through the
  current session branch.
- Every automatic allow, human allow, session allow, block, timeout, cancel, and
  headless pass becomes an audit entry.
- Power Tool Mode is off by default, can be limited to selected native families,
  and requires a separate production/unknown-org opt-in. With `mode=all`, direct
  browser commands auto-approve only when tracked org facts or a trusted
  Salesforce-owned URL proves a developer, scratch, sandbox, or trial target.
- Strictly validated temporary-directory cleanup can be auto-allowed; other
  dangerous commands are confirmed or hard-blocked according to rule behavior.
- Disabling the extension removes this mediation layer; the Manager calls that
  out before changing package state.

## References

Canonical terminology lives in [`CONTEXT.md`](../../CONTEXT.md). Durable design
trade-offs live in the generated [ADR lifecycle index](../../docs/adr/README.md),
including fail-closed behavior, Safety Envelopes, rule-derived guidance,
session approvals, org classification, rule behavior, and native mutation
mediation.

## Troubleshooting

**Production confirms fire for a non-production org:** Inspect `/sf-guardrail audit` to see whether org type came from cache, lookup, a trusted URL, a protected alias, or a fail-closed guess. Scratch ownership (`devHubUsername` / expiration), sandbox and Dev Hub flags, Organization edition, and trusted Salesforce-owned non-production hosts are classification evidence. Refresh authentication/environment state before changing alias policy.

**A protected file remains blocked after removing an override:** Bundled rules
merge by stable id. Add an explicit disabled/no-op override instead of merely
omitting the bundled rule.

**Headless CI is blocked:** Prefer a non-production CI target and rehearsals.
When unattended confirmation is intentional, set the documented headless
operator control and retain the audit output; hard blocks remain active.

**Audit is empty after resume:** Decisions belong to the active session file.
Confirm that the resumed branch is the one that recorded the decision.

## Pi credential commands

Pi owns provider credentials; Guardrail only mediates model-issued shell calls
that reveal or change them. Both rules ask for approval by default:

- `pi-auth-credential-output` covers `pi auth print-api-key`,
  `pi auth print-bearer-token`, and `pi auth check --credentials`.
- `pi-auth-credential-change` covers `pi auth login` and `pi auth logout`, which
  replace or remove a stored login without prompting in a non-interactive shell.

Plain `pi auth check` remains allowed. Interactive `/login` and `/logout` are
human-driven and are not gated.

## Fin CLI install

`sf_fin action='install'` with `allow_mutation=true` is a native mutation
(`native-sf-fin-cli-install`) that runs a global npm install of the Fin CLI.
Planning without `allow_mutation` is prompt-free. No Salesforce org is
involved, so it asks for approval by default and Power Tool Mode auto-approves
it when the **Fin CLI install** family is selected (or mode is all
confirm-class decisions) without the production/unknown-org opt-in.

## Fin procedure writes and state

`sf_fin` procedure operations involve no Salesforce org:

- `sdk upload`, `upload_simulations`, and `simulate` are
  `native-sf-fin-procedure-write`.
- `sdk publish` / `pause` with `allow_mutation=true` are
  `native-sf-fin-procedure-state`. They are exact approvals with no session
  grant, because publishing puts a procedure in front of customers. Planning
  without `allow_mutation` is prompt-free.

- `sdk guidance_state` with `allow_mutation=true` uses the same exact,
  no-session rule, because live guidance changes every answer at once.
  `sdk create_data_connector` is a procedure-write.
- `agent run` is `native-sf-fin-agent-run`: it starts a real Fin Agent API
  conversation, and a conversation Fin resolves is a billable outcome. Access
  checks, capability listing, and `surfaces` are prompt-free.

All of these ask for approval by default. Power Tool Mode auto-approves them
when the **Fin CLI and Operator** family is selected.

## Integration and Flow production controls

SF Guardrail owns org-sensitive safety policy for `sf_integrate` mutations and
`sf_flow` lifecycle mutations. The family tools keep execution-intent, exact-target,
plan/version, validation, and resulting-state checks; they do not independently
refuse production or unknown orgs. Read-only preflight reports capabilities, not
permission to mutate.

In Manager settings → Salesforce org operation rules:

- `native-sf-integrate-prod` covers setup, credential population, and OAuth authorization.
- `native-sf-flow-prod` covers Draft deployment, deploy/activate, exact-version activation, and deactivation.

Both rules default to **Block** for production and unknown targets. **Ask me** uses
the normal approval path. **Off** removes the additional org-sensitive restriction;
the native mutation still requires confirmation unless an existing approval or
operator setting permits it.

Power Tool Mode includes Integration and Flow families. Production/unknown
confirmation decisions require its separate production/unknown opt-in before
auto-approval. Hard blocks always win and all decisions use the existing audit
trail. Disabling Guardrail removes this safety mediation; it does not enable a
hidden second policy layer in the family tools. Disposable E2E cleanup remains
restricted to non-production targets because it runs outside the Pi tool boundary.

## File Structure

<!-- GENERATED:file-structure:start -->

```
extensions/sf-guardrail/
  lib/                        ← implementation modules
  tests/                      ← Behavior Proofs and test fixtures
  AGENTS.md                   ← agent editing rules
  index.ts                    ← Pi extension entry point
  manifest.json               ← source-of-truth extension metadata
  README.md                   ← human behavior and usage
  SF_GUARDRAIL_DEFAULTS.json  ← bundled Guardrail rule defaults
```

<!-- GENERATED:file-structure:end -->
