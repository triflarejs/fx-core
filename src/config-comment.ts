/**
 * PenguinMod config-comment emission.
 *
 * PenguinMod stores per-project runtime settings (framerate, stage size, turbo,
 * interpolation, ...) inside a stage comment whose final line ends with the
 * magic string ` // _twconfig_` followed by JSON. We reproduce that format
 * exactly so the settings round-trip through PenguinMod's own loader. The
 * `_twconfig_` spelling is PenguinMod's on-disk format and must not change.
 *
 * This is the filesystem-free half of config handling: it takes an already
 * normalized project config object and only formats it. Reading YAML stays in
 * a Node host.
 */
import { productName } from './brand.js';
import type { ProjectConfig } from './types.js';

/** Defaults for project settings that reach PenguinMod's runtime config. */
export const DEFAULT_PROJECT = {
  get name() {
    return `${productName()} Project`;
  },
  framerate: 30,
  width: 480,
  height: 360,
  turbo: false,
  interpolation: false,
  hq: false,
  runtime: {},
  extensions: [],
  unsandboxed: [],
};

/** PenguinMod's stage-comment magic string (unchanged on disk). */
export const CONFIG_MAGIC = ' // _twconfig_';

const COMMENT_PREAMBLE =
  'Configuration for https://penguinmod.com/\n' +
  "You can move, resize, and minimize this comment, but don't edit it by hand. " +
  'This comment can be deleted to remove the stored settings.';

/** Build the differing-from-default config payload. */
export function configPayload(project: ProjectConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (project.framerate && project.framerate !== DEFAULT_PROJECT.framerate) out.framerate = project.framerate;
  if (project.turbo) out.turbo = true;
  if (project.interpolation) out.interpolation = true;
  if (project.hq) out.hq = true;
  if (project.width && project.width !== DEFAULT_PROJECT.width) out.width = project.width;
  if (project.height && project.height !== DEFAULT_PROJECT.height) out.height = project.height;

  const defaultRuntime: Record<string, unknown> = {
    maxClones: 300,
    miscLimits: true,
    fencing: true,
  };
  const runtime: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(project.runtime || {})) {
    if (value !== defaultRuntime[key]) runtime[key] = value;
  }
  if (Object.keys(runtime).length) out.runtimeOptions = runtime;

  return out;
}

/**
 * Full text for the stage config comment, or null when everything is at its
 * default.
 */
export function configComment(project: ProjectConfig): string | null {
  const payload = configPayload(project);
  if (Object.keys(payload).length === 0) return null;
  return `${COMMENT_PREAMBLE}\n${JSON.stringify(payload)}${CONFIG_MAGIC}`;
}
