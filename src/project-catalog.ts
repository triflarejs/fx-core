/**
 * Project extension catalog assembly for compile, test and run.
 */
import type { ProjectFs } from './fs.js';
import { DEFAULT_SECURITY, type SecuritySettings } from './config.js';
import { resolveProjectExtensions, type ResolvedExtension } from './extension-resolution.js';

export interface ProjectCatalog {
  catalog: Record<string, any>;
  extensionUrls: Record<string, string>;
  extensionIds: string[];
  extensions: ResolvedExtension[];
  warnings: string[];
  diagnostics: any[];
  unsandboxed: string[];
}

/** Resolve configured extensions into one catalog and id -> URL map. */
export async function loadProjectCatalog({
  fs,
  configDir,
  loaded,
  security = loaded?.fx?.security ?? DEFAULT_SECURITY,
  trustedExtensions = [],
  fetchImpl,
}: {
  fs: ProjectFs;
  configDir: string;
  loaded: any;
  security?: SecuritySettings;
  trustedExtensions?: string[];
  fetchImpl?: typeof fetch;
}): Promise<ProjectCatalog> {
  return resolveProjectExtensions({
    fs,
    configDir,
    loaded,
    security,
    trustedExtensions,
    fetchImpl,
  });
}
