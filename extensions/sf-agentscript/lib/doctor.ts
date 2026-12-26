/* SPDX-License-Identifier: Apache-2.0 */
/**
 * `/sf-agentscript` command renderer.
 *
 * Produces the doctor report (SDK package load status, dialect probe) and a
 * usage hint when the user passes an unknown subcommand.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import type { ExtensionDoctorReport } from "../../../lib/common/doctor/registry.ts";
import { boundedPromise } from "./bounded-salesforce-transport.ts";
import {
  AGENT_SCRIPT_PACKAGES,
  collectLockedAgentScriptVersions,
  type AgentScriptPackageCatalogEntry,
} from "./package-catalog.ts";
import { AGENTFORCE_SDK_PACKAGE, loadAgentforceSDK } from "./sdk.ts";
import { probeSfapReadiness, type SfapReadinessReport } from "./sfap-readiness.ts";

// -------------------------------------------------------------------------------------------------
// Status shape
// -------------------------------------------------------------------------------------------------

export interface AgentScriptPackageStatus {
  name: string;
  kind: "direct" | "transitive";
  declaredVersion?: string;
  resolvedVersion?: string;
  resolvedVersions?: string[];
  latestVersion?: string;
  freshness?: "current" | "update_available" | "unknown";
  loaded: boolean;
}

export interface DoctorStatus {
  sdkLoaded: boolean;
  sdkPackage: string;
  sdkPackageVersion?: string;
  agentScriptPackages: AgentScriptPackageStatus[];
  packageCoherent: boolean;
  packageIssues: string[];
  dialectsProbed: string[];
  loadError?: string;
  upstreamNote: string;
  /** P7 additions — health checks beyond "SDK loaded". */
  salesforceCoreResolved: boolean;
  salesforceCoreVersion?: string;
  sfdxAgentsWritable: boolean;
  sfdxAgentsPath: string;
  sfapReadiness?: SfapReadinessReport;
}

// -------------------------------------------------------------------------------------------------
// Probe
// -------------------------------------------------------------------------------------------------

export async function probeDoctor(
  cwd: string,
  targetOrg?: string,
  options: { includeFreshness?: boolean } = {},
): Promise<DoctorStatus> {
  const sdk = await loadAgentforceSDK();

  const dialectsProbed: string[] = [];
  let loadError: string | undefined;
  let sdkLoaded = false;

  if (sdk) {
    sdkLoaded = true;
    try {
      const resolved = sdk.resolveDialect("", { dialects: [sdk.agentforceDialect] });
      dialectsProbed.push(resolved.dialect.name);
    } catch (error) {
      loadError = `Dialect probe threw: ${error instanceof Error ? error.message : String(error)}`;
      sdkLoaded = false;
    }
  } else {
    loadError = `${AGENTFORCE_SDK_PACKAGE} failed to import.`;
  }

  const agentScriptPackages = await readAgentScriptPackageStatuses(options.includeFreshness);
  const packageIssues = packageCoherenceIssues(agentScriptPackages);
  const sdkPackageVersion = agentScriptPackages.find(
    (pkg) => pkg.name === AGENTFORCE_SDK_PACKAGE,
  )?.declaredVersion;
  const upstreamNote = sdkPackageVersion
    ? `${AGENTFORCE_SDK_PACKAGE}@${sdkPackageVersion}`
    : AGENTFORCE_SDK_PACKAGE;

  // P7: @salesforce/core resolves?
  let salesforceCoreResolved = false;
  let salesforceCoreVersion: string | undefined;
  try {
    // Use a dynamic import so a missing dep doesn't fail the whole probe.
    const core = await import("@salesforce/core");
    salesforceCoreResolved = typeof core.Org?.create === "function";
    try {
      const fs = await import("node:fs/promises");
      const pkgPath = await import.meta.resolve?.("@salesforce/core/package.json");
      if (pkgPath) {
        const url = new URL(pkgPath);
        const raw = await fs.readFile(url.pathname, "utf8");
        const parsed = JSON.parse(raw) as { version?: string };
        salesforceCoreVersion = parsed.version;
      }
    } catch {
      /* version is best-effort */
    }
  } catch {
    /* dep missing */
  }

  // P7: .sfdx/agents/ writable? Create the dir if missing (it's our session
  // store target). sf-guardrail allows it via the carve-out.
  const sfdxAgentsPath = path.join(cwd, ".sfdx", "agents");
  let sfdxAgentsWritable: boolean;
  try {
    const fs = await import("node:fs/promises");
    if (!existsSync(sfdxAgentsPath)) {
      await fs.mkdir(sfdxAgentsPath, { recursive: true });
    }
    await access(sfdxAgentsPath, constants.W_OK);
    sfdxAgentsWritable = true;
  } catch {
    sfdxAgentsWritable = false;
  }

  let sfapReadiness: SfapReadinessReport | undefined;
  if (targetOrg) {
    try {
      sfapReadiness = await probeSfapReadiness(targetOrg);
    } catch {
      // Keep the core doctor useful even when the org readiness probe fails.
    }
  }

  return {
    sdkLoaded,
    sdkPackage: AGENTFORCE_SDK_PACKAGE,
    sdkPackageVersion,
    agentScriptPackages,
    packageCoherent: packageIssues.length === 0,
    packageIssues,
    dialectsProbed,
    loadError,
    upstreamNote,
    salesforceCoreResolved,
    salesforceCoreVersion,
    sfdxAgentsWritable,
    sfdxAgentsPath,
    sfapReadiness,
  };
}

type RuntimeAgentScriptPackage = Exclude<AgentScriptPackageCatalogEntry, { kind: "dev" }>;

function isRuntimeAgentScriptPackage(
  pkg: AgentScriptPackageCatalogEntry,
): pkg is RuntimeAgentScriptPackage {
  return pkg.kind !== "dev";
}

async function readAgentScriptPackageStatuses(
  includeFreshness = false,
): Promise<AgentScriptPackageStatus[]> {
  const fs = await import("node:fs/promises");
  let dependencies: Record<string, string> = {};
  try {
    const raw = await fs.readFile(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { dependencies?: Record<string, string> };
    dependencies = parsed.dependencies ?? {};
  } catch {
    dependencies = {};
  }

  const lockedVersions = await readLockedPackageVersions(fs);
  const runtimePackages = AGENT_SCRIPT_PACKAGES.filter(isRuntimeAgentScriptPackage);

  return Promise.all(
    runtimePackages.map(async (pkg) => {
      const resolvedVersion = await readInstalledPackageVersion(pkg.name);
      const resolvedVersions =
        lockedVersions.get(pkg.name) ?? (resolvedVersion ? [resolvedVersion] : []);
      const latestVersion = includeFreshness ? await fetchLatestNpmVersion(pkg.name) : undefined;
      return {
        ...pkg,
        declaredVersion: dependencies[pkg.name],
        resolvedVersion,
        ...(resolvedVersions.length > 0 ? { resolvedVersions } : {}),
        latestVersion,
        freshness: latestVersion
          ? resolvedVersion === latestVersion
            ? "current"
            : "update_available"
          : undefined,
        loaded: Boolean(resolvedVersion),
      };
    }),
  );
}

async function readLockedPackageVersions(
  fs: typeof import("node:fs/promises"),
): Promise<Map<string, string[]>> {
  try {
    const raw = await fs.readFile(new URL("../../../package-lock.json", import.meta.url), "utf8");
    const lock = JSON.parse(raw) as {
      packages?: Record<string, { version?: string }>;
    };
    return collectLockedAgentScriptVersions(lock.packages ?? {});
  } catch {
    // Installed packages may not retain the repository lockfile. Runtime
    // resolution still proves the primary package path in that environment.
    return new Map();
  }
}

export function packageCoherenceIssues(packages: AgentScriptPackageStatus[]): string[] {
  const issues: string[] = [];
  for (const pkg of packages) {
    if (!pkg.loaded) issues.push(`${pkg.name} is not resolvable`);
    if (pkg.kind === "direct" && !pkg.declaredVersion) {
      issues.push(`${pkg.name} is not declared directly`);
    }
    if ((pkg.resolvedVersions?.length ?? 0) > 1) {
      issues.push(`${pkg.name} resolves multiple versions: ${pkg.resolvedVersions?.join(", ")}`);
    }
  }
  return issues;
}

export function npmRegistryPackageUrl(packageName: string): string {
  return `https://registry.npmjs.org/${encodeURIComponent(packageName).replaceAll("%40", "@")}`;
}

async function fetchLatestNpmVersion(packageName: string): Promise<string | undefined> {
  try {
    const url = npmRegistryPackageUrl(packageName);
    const controller = new AbortController();
    try {
      const response = await boundedPromise(
        fetch(url, { headers: { accept: "application/json" }, signal: controller.signal }),
        `npm registry lookup for ${packageName}`,
      );
      if (!response.ok) return undefined;
      const body = (await response.json()) as { "dist-tags"?: { latest?: unknown } };
      const latest = body["dist-tags"]?.latest;
      return typeof latest === "string" ? latest : undefined;
    } finally {
      controller.abort();
    }
  } catch {
    return undefined;
  }
}

async function readInstalledPackageVersion(packageName: string): Promise<string | undefined> {
  const fs = await import("node:fs/promises");
  // Look where npm installs it: the compiled OMP host cannot resolve a bare package name.
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
    const packageJson = path.join(dir, "node_modules", packageName, "package.json");
    try {
      return (JSON.parse(await fs.readFile(packageJson, "utf8")) as { version?: string }).version;
    } catch {
      if (dir === path.dirname(dir)) return undefined;
    }
  }
}

// -------------------------------------------------------------------------------------------------
// Rendering
// -------------------------------------------------------------------------------------------------

/**
 * Adapter for the shared `/sf-pi doctor` aggregator. Returns the same
 * underlying probe as the standalone `/sf-agentscript doctor` view,
 * shaped into per-check rows so the manager can render them next to other
 * extensions' diagnostics.
 */
export async function runExtensionDoctor(cwd: string): Promise<ExtensionDoctorReport> {
  const status = await probeDoctor(cwd);
  const checks: ExtensionDoctorReport["checks"] = [];

  if (status.sdkLoaded) {
    checks.push({
      id: "agentscript.sdk-loaded",
      severity: "ok",
      title: `Official AgentScript SDK loaded (${status.upstreamNote})`,
      detail: `package: ${status.sdkPackage}`,
    });
    if (status.dialectsProbed.length > 0) {
      checks.push({
        id: "agentscript.dialects-probed",
        severity: "ok",
        title: "Dialect probe succeeded",
        detail: status.dialectsProbed.join(", "),
      });
    }
  } else {
    checks.push({
      id: "agentscript.sdk-load-failed",
      severity: "error",
      title: "Official AgentScript SDK failed to load",
      detail: status.loadError ?? "Unknown SDK load failure",
      fix: "Run `npm install` at the repo root or reinstall sf-pi.",
    });
  }

  if (!status.packageCoherent) {
    checks.push({
      id: "agentscript.package-versions",
      severity: "warn",
      title: "AgentScript package graph is not coherent",
      detail: status.packageIssues.join("; "),
      fix: "Run `npm install` at the repo root and re-run /sf-agentscript doctor --packages.",
    });
  } else if (status.agentScriptPackages.length > 0) {
    checks.push({
      id: "agentscript.package-versions",
      severity: "ok",
      title: "AgentScript package graph is coherent",
      detail: status.agentScriptPackages.map(renderPackageStatusCompact).join("; "),
    });
  }

  if (status.salesforceCoreResolved) {
    checks.push({
      id: "agentscript.salesforce-core",
      severity: "ok",
      title: `@salesforce/core resolved${status.salesforceCoreVersion ? ` (v${status.salesforceCoreVersion})` : ""}`,
      detail: "Salesforce auth context available for bounded Agent Script transports.",
    });
  } else {
    checks.push({
      id: "agentscript.salesforce-core",
      severity: "error",
      title: "@salesforce/core not resolvable",
      detail:
        "Eval, trace, preview, and lifecycle tools require @salesforce/core for org auth resolution.",
      fix: "Run `npm install` at the repo root.",
    });
  }

  if (status.sfdxAgentsWritable) {
    checks.push({
      id: "agentscript.sfdx-agents-writable",
      severity: "ok",
      title: ".sfdx/agents/ is writable",
      detail: status.sfdxAgentsPath,
    });
  } else {
    checks.push({
      id: "agentscript.sfdx-agents-writable",
      severity: "warn",
      title: ".sfdx/agents/ is not writable",
      detail: status.sfdxAgentsPath,
      fix: "Confirm sf-guardrail allows .sfdx/agents/** (carve-out) and the directory is not read-only.",
    });
  }

  const errorCount = checks.filter((c) => c.severity === "error").length;
  const summary = errorCount === 0 ? "\u2713 Healthy" : `\u2717 ${errorCount} issue(s)`;

  return { extensionId: "sf-agentscript", title: "SF Agent Script", checks, summary };
}

export function renderDoctorReport(status: DoctorStatus): string {
  const lines = ["SF Agent Script — doctor", ""];

  if (status.sdkLoaded) {
    lines.push(`✅ SDK: loaded (${status.upstreamNote})`);
    lines.push(`   package: ${status.sdkPackage}`);
    if (status.dialectsProbed.length > 0) {
      lines.push(`   dialects: ${status.dialectsProbed.join(", ")}`);
    }
  } else {
    lines.push(`❌ SDK: not loaded`);
    lines.push(`   package: ${status.sdkPackage}`);
    if (status.loadError) lines.push(`   reason: ${status.loadError}`);
    lines.push("   tip: run `npm install` at the repo root or reinstall sf-pi.");
  }

  if (status.agentScriptPackages.length > 0) {
    lines.push("", "AgentScript packages:");
    for (const pkg of status.agentScriptPackages) {
      lines.push(renderPackageStatusLine(pkg));
    }
    lines.push(
      status.packageCoherent
        ? "✅ package coherence: one compatible toolchain"
        : `⚠️  package coherence: ${status.packageIssues.join("; ")}`,
    );
  }

  if (status.salesforceCoreResolved) {
    lines.push(
      `✅ @salesforce/core: resolved${status.salesforceCoreVersion ? ` (v${status.salesforceCoreVersion})` : ""}`,
    );
  } else {
    lines.push(`❌ @salesforce/core: not resolvable — run \`npm install\``);
  }

  lines.push(
    status.sfdxAgentsWritable
      ? `✅ .sfdx/agents/: writable`
      : `⚠️  .sfdx/agents/: not writable (preview sessions will fail) — ${status.sfdxAgentsPath}`,
  );

  if (status.sfapReadiness) {
    const r = status.sfapReadiness;
    lines.push("", `SFAP readiness (${r.target_org}):`);
    lines.push(renderSfapProbe("Named-user JWT", r.named_user_jwt));
    lines.push(renderSfapProbe("Evaluation API", r.eval_api));
    lines.push(renderSfapProbe("AI Agent authoring", r.authoring_api));
    lines.push(renderSfapProbe("AI Agent preview", r.preview_api));
    lines.push(
      "   note: /einstein/evaluation/* and /einstein/ai-agent/* are separately gated route families.",
    );
  }

  return lines.join("\n");
}

function renderPackageStatusCompact(pkg: AgentScriptPackageStatus): string {
  const declared = pkg.declaredVersion ? ` declared ${pkg.declaredVersion}` : "";
  const resolved = pkg.resolvedVersion ? ` resolved ${pkg.resolvedVersion}` : " unresolved";
  const latest = pkg.latestVersion ? ` latest ${pkg.latestVersion}` : "";
  return `${pkg.name} (${pkg.kind}${declared},${resolved}${latest})`;
}

function renderPackageStatusLine(pkg: AgentScriptPackageStatus): string {
  const icon = pkg.loaded ? (pkg.freshness === "update_available" ? "⚠️" : "✅") : "⚠️";
  const declared = pkg.declaredVersion ? `declared ${pkg.declaredVersion}` : "not declared";
  const resolved = pkg.resolvedVersion ? `resolved ${pkg.resolvedVersion}` : "not resolved";
  const latest = pkg.latestVersion ? `, latest ${pkg.latestVersion}` : "";
  const freshness = pkg.freshness ? `, ${pkg.freshness.replace("_", " ")}` : "";
  return `${icon} ${pkg.name}: ${pkg.kind}, ${declared}, ${resolved}${latest}${freshness}`;
}

function renderSfapProbe(
  label: string,
  probe: { status: string; detail: string; http_status?: number },
): string {
  const icon =
    probe.status === "ok" || probe.status === "reachable"
      ? "✅"
      : probe.status === "skipped"
        ? "⏭️"
        : "⚠️";
  const http = probe.http_status ? ` HTTP ${probe.http_status}` : "";
  return `${icon} ${label}:${http} ${probe.detail}`;
}
