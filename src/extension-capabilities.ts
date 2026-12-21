/**
 * Capability audit for resolved extensions.
 *
 * Uses the static detector in `extensions.ts` and combines the result with the
 * resolved sandbox mode, trust state and block kinds. The audit is advisory.
 */
import {
  detectExtensionCapabilities as detectSourceCapabilities,
  type DetectedExtensionCapabilities,
} from './extensions.js';
import type { ResolvedExtension, ResolvedExtensions } from './extension-resolution.js';

export interface ExtensionCapabilities {
  network: boolean;
  dom: boolean;
  dynamicCode: boolean;
  storage: boolean;
  unsandboxedApi: boolean;
  workers: boolean;
  clipboard: boolean;
  geolocation: boolean;
  media: boolean;
  fileAccess: boolean;
  externalResources: boolean;
}

export const CAPABILITY_NAMES: Array<keyof ExtensionCapabilities> = [
  'network',
  'dom',
  'dynamicCode',
  'storage',
  'unsandboxedApi',
  'workers',
  'clipboard',
  'geolocation',
  'media',
  'fileAccess',
  'externalResources',
];

export interface BlockKindCounts {
  command: number;
  reporter: number;
  boolean: number;
  hat: number;
  total: number;
}

export interface ExtensionSourceAudit {
  capabilities: ExtensionCapabilities;
  /** Short permission names derived from the detected capabilities. */
  permissions: string[];
  /** Detected APIs that the Fx sandbox shim does not provide. */
  unsupported: string[];
}

export interface ExtensionCapabilityReport {
  id: string;
  name: string;
  label: string;
  builtin: boolean;
  sandboxMode: ResolvedExtension['sandboxMode'];
  trusted: boolean;
  requiresUnsandboxed: boolean;
  sourceAvailable: boolean;
  capabilities: ExtensionCapabilities;
  permissions: string[];
  detected: DetectedExtensionCapabilities;
  unsupported: string[];
  blockKinds: BlockKindCounts;
}

export interface ExtensionRisk {
  extension: string;
  severity: 'info' | 'warning' | 'error';
  capability?: keyof ExtensionCapabilities;
  message: string;
}

export interface ExtensionCapabilityAudit {
  extensions: ExtensionCapabilityReport[];
  /** Union of required permissions across all extensions, sorted. */
  required: string[];
  unsandboxed: string[];
  risks: ExtensionRisk[];
}

export type CapabilityAuditInput = ResolvedExtensions | ResolvedExtension[] | { extensions: ResolvedExtension[] };

function mapDetected(detected: DetectedExtensionCapabilities): ExtensionCapabilities {
  const flags = detected.capabilities;
  return {
    network: flags.network,
    dom: flags.dom,
    dynamicCode: flags.eval || flags.dynamicImport,
    storage: flags.storage,
    unsandboxedApi: flags.unsandboxed || flags.node,
    workers: flags.workers,
    clipboard: flags.clipboard,
    geolocation: flags.geolocation,
    media: flags.media,
    fileAccess: flags.fileAccess,
    externalResources: flags.externalResources,
  };
}

/** Scan extension source text for capability-sensitive APIs. */
export function auditExtensionSource(source: string): ExtensionSourceAudit {
  const detected = detectSourceCapabilities(source);
  return {
    capabilities: mapDetected(detected),
    permissions: detected.permissions,
    unsupported: detected.unsupported,
  };
}

function countBlockKinds(blocks: any[]): BlockKindCounts {
  const counts: BlockKindCounts = {
    command: 0,
    reporter: 0,
    boolean: 0,
    hat: 0,
    total: 0,
  };
  const visit = (list: any[]) => {
    for (const block of list ?? []) {
      if (Array.isArray(block)) {
        visit(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      // Resolved blocks use `kind`; getInfo blocks use `blockType`.
      const kind =
        block.kind ??
        (block.blockType === 'Boolean'
          ? 'boolean'
          : block.blockType === 'reporter'
            ? 'reporter'
            : block.blockType === 'hat' || block.blockType === 'event'
              ? 'hat'
              : block.blockType === 'label' || block.blockType === 'button' || block.blockType === 'xml'
                ? null
                : 'command');
      if (kind && Object.hasOwn(counts, kind)) {
        counts[kind as keyof BlockKindCounts] += 1;
        counts.total += 1;
      }
    }
  };
  visit(blocks);
  return counts;
}

function blockKindsFor(extension: ResolvedExtension): BlockKindCounts {
  const fromBlocks = countBlockKinds(extension.blocks ?? []);
  if (fromBlocks.total > 0) return fromBlocks;
  const catalogBlocks = Object.values(extension.catalog ?? {}).map((entry: any) => ({ kind: entry?.kind }));
  if (catalogBlocks.length > 0) return countBlockKinds(catalogBlocks);
  const infoBlocks = (extension.infos ?? []).flatMap((info: any) => (Array.isArray(info?.blocks) ? info.blocks : []));
  return countBlockKinds(infoBlocks);
}

function getExtensions(input: CapabilityAuditInput): ResolvedExtension[] {
  if (Array.isArray(input)) return input;
  if (input && Array.isArray((input as any).extensions)) return (input as any).extensions;
  return [];
}

/** Build a capability report for resolved extensions. */
export function auditExtensionCapabilities(input: CapabilityAuditInput): ExtensionCapabilityAudit {
  const extensions: ExtensionCapabilityReport[] = [];
  const required = new Set<string>();
  const unsandboxed: string[] = [];
  const risks: ExtensionRisk[] = [];

  for (const extension of getExtensions(input)) {
    const detected: DetectedExtensionCapabilities = extension.source
      ? (extension.capabilities ?? detectSourceCapabilities(extension.source))
      : detectSourceCapabilities('', {
          unsandboxed: Boolean(extension.requiresUnsandboxed),
        });
    const capabilities = mapDetected(detected);
    for (const name of CAPABILITY_NAMES) if (capabilities[name]) required.add(name);
    const report: ExtensionCapabilityReport = {
      id: extension.id,
      name: extension.name,
      label: extension.label,
      builtin: Boolean(extension.builtin),
      sandboxMode: extension.sandboxMode,
      trusted: Boolean(extension.trusted),
      requiresUnsandboxed: Boolean(extension.requiresUnsandboxed),
      sourceAvailable: Boolean(extension.source),
      capabilities,
      permissions: detected.permissions,
      detected,
      unsupported: detected.unsupported,
      blockKinds: blockKindsFor(extension),
    };
    extensions.push(report);
    if (report.requiresUnsandboxed || report.sandboxMode === 'unsandboxed') unsandboxed.push(report.id);

    if (!report.builtin && report.sourceAvailable) {
      if (capabilities.unsandboxedApi && report.sandboxMode !== 'unsandboxed') {
        risks.push({
          extension: report.id,
          severity: 'warning',
          capability: 'unsandboxedApi',
          message: `extension "${report.id}" touches unsandboxed VM/Node APIs while running in ${report.sandboxMode} mode`,
        });
      }
      if (capabilities.network && report.sandboxMode === 'worker') {
        risks.push({
          extension: report.id,
          severity: 'warning',
          capability: 'network',
          message: `extension "${report.id}" uses network APIs; confirm its host allows network access`,
        });
      }
      if (capabilities.dynamicCode) {
        risks.push({
          extension: report.id,
          severity: 'warning',
          capability: 'dynamicCode',
          message: `extension "${report.id}" uses dynamic code evaluation; review its source before trusting it`,
        });
      }
      if (report.requiresUnsandboxed) {
        risks.push({
          extension: report.id,
          severity: 'warning',
          capability: 'unsandboxedApi',
          message: `extension "${report.id}" requires unsandboxed mode and is trusted only when explicitly allowed`,
        });
      }
      if (detected.unsupported.length > 0) {
        risks.push({
          extension: report.id,
          severity: 'info',
          message: `extension "${report.id}" uses APIs not provided by the metadata sandbox: ${detected.unsupported.join(', ')}`,
        });
      }
    }
  }

  return {
    extensions,
    required: [...required].sort(),
    unsandboxed: [...new Set(unsandboxed)].sort(),
    risks,
  };
}
