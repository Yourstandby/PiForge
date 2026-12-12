/**
 * Pure-type surface split out of the runtime module.
 *
 * Client components only need these types; importing them from the runtime module
 * (which imports fs/path/SDK) drags node built-ins into the browser bundle and
 * Turbopack fails with "Module not found: Can't resolve 'fs'".
 */
export type ExtensionScope = "global" | "project" | "user" | "system";

export interface ExtensionInfo {
  id: string;
  name: string;
  path: string;
  source: string;
  scope: ExtensionScope;
  enabled: boolean;
  tools?: string[];
}

export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
  scope: ExtensionScope;
  disableModelInvocation?: boolean;
}

export interface ExtensionDiagnostic {
  type: string;
  message: string;
  path?: string;
  scope?: ExtensionScope;
}
