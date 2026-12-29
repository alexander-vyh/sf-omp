/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Runtime helpers for Agent Script syntax trees, from the package that builds them.
 *
 * OMP gives extension code its own copy of `@sf-agentscript/language`. The class
 * checks in that copy reject every node that `@sf-agentscript/agentforce` parsed with
 * its own, so references and transitions look missing. Import values from here, and
 * only types from `@sf-agentscript/language`.
 */
import * as agentforce from "@sf-agentscript/agentforce";
import type * as Language from "@sf-agentscript/language";

// Both packages declare these classes, so TypeScript sees them as unrelated.
export const {
  LintEngine,
  attachDiagnostic,
  decomposeAtMemberExpression,
  findAllReferences,
  findSuggestion,
  inferExpressionType,
  isNamedMap,
  storeKey,
  walkAstExpressions,
  walkDefinitionKeys,
} = agentforce as unknown as typeof Language;
