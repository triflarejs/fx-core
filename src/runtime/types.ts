/**
 * Host boundary for the headless PenguinMod VM.
 *
 * The core never imports the 3.7 MB VM bundle: a browser bundle, a worker, or
 * an embedder that already ships scratch-vm registers a loader once. Test and
 * run execution then use the same code path everywhere.
 */

export interface VmProject {
  runtime: any;
  [key: string]: any;
}

export interface ProjectLoaderOptions {
  /** Trust and load the project's own configured extensions. */
  allowProjectExtensions?: boolean;
  /** Extension URLs the host already trusts for unsandboxed execution. */
  trustedExtensionUrls?: string[];
  /** Verified extension URLs that may load from the project. */
  allowedExtensionUrls?: string[];
  /** Resolved sandbox mode keyed by extension URL. */
  extensionSandboxModes?: Record<string, string>;
  /** Call security rules passed to the VM hooks. */
  security?: {
    network?: boolean;
    filesystem?: boolean;
    extensions?: 'sandboxed' | 'unsandboxed';
  };
  /** Extra scratch-vm extension modules, keyed by extension id. */
  extensionModules?: Record<string, unknown>;
}

export type ProjectLoader = (sb3: Uint8Array, options: ProjectLoaderOptions) => Promise<VmProject>;

let projectLoader: ProjectLoader | null = null;

/** Register the VM project loader for this realm (browser, worker or test). */
export function setProjectLoader(loader: ProjectLoader | null): void {
  projectLoader = loader;
}

/** The registered loader, if any. */
export function getProjectLoader(): ProjectLoader | null {
  return projectLoader;
}

/** Load a project, failing with an actionable message when no VM is wired up. */
export async function loadProject(sb3: Uint8Array, options: ProjectLoaderOptions = {}): Promise<VmProject> {
  if (!projectLoader)
    throw new Error(
      'No PenguinMod VM loader is registered; call setProjectLoader() with your scratch-vm build before running tests',
    );
  return projectLoader(sb3, options);
}
