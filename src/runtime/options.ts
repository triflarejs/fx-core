/** Shared option types for `test()` and `run()`. */
import type { EndpointGrants, EndpointHostAdapter, EndpointLimits, RunMode } from '../run/endpoints/types.js';

export interface SecurityOptions {
  network?: boolean;
  filesystem?: boolean;
  extensions?: 'sandboxed' | 'unsandboxed';
}

export type PromptInput = string | string[] | Record<string, string> | ((message: string) => string | Promise<string>);

/** Exact test selector. `file` is a project-relative test file path when given. */
export interface TestSelection {
  name: string;
  file?: string;
}

/** A test name alone, or an exact file/name pair. */
export type TestSelectionInput = string | TestSelection;

export interface NodeChildProcessOptions {
  /** Executable used to start the child. Defaults to the current Node or binary. */
  execPath?: string;
  /** Script entry for fork mode. Defaults to the bundled child.js. */
  entry?: string;
  /** Extra arguments passed after Node permission flags. */
  args?: string[];
  /** Extra private environment variables for the child process. */
  env?: Record<string, string>;
  /** Use spawn with an IPC channel instead of fork. Needed for a SEA binary. */
  spawn?: boolean;
  /** Read paths allowed for the child process under --permission. */
  fsRead?: string[];
}

export interface ExecutionOptions {
  filter?: string;
  /** Exact test names (or file/name pairs). Takes precedence over `filter`. */
  testSelection?: TestSelectionInput[];
  entry?: string;
  files?: string[];
  timeout?: number;
  hardTimeout?: number;
  seed?: number;
  ticksPerSecond?: number;
  failOnRuntimeError?: boolean;
  slow?: boolean;
  allowExternalIO?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: any) => void;
  prompt?: PromptInput;
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  security?: SecurityOptions;
  trustedExtensions?: string[];
  projectConfig?: Record<string, any>;
  fxConfig?: Record<string, any>;
  useConfigFile?: boolean;
  testPattern?: string | null;
  runPattern?: string | null;
  mode?: RunMode;
  lifetime?: number;
  idleTimeout?: number;
  drainTimeout?: number;
  endpointGrants?: EndpointGrants;
  endpointLimits?: Partial<EndpointLimits>;
  endpointHost?: EndpointHostAdapter;
  /** Host-supplied VM bundle source or bytes instead of the vendored file. */
  vmBundle?: string | Uint8Array;
  /** Base path for relative requires from an in-memory VM bundle. */
  vmBundlePath?: string;
  /** Override how the Node child process starts. */
  child?: NodeChildProcessOptions;
  /** Browser runtime only: worker script URL. Ignored when `createWorker` is set. */
  workerUrl?: string | URL;
  /**
   * Browser runtime only: create the execution worker directly. Takes precedence over `workerUrl`.
   * The runtime takes ownership and terminates the worker when the call ends, so return a new worker for each call.
   */
  createWorker?: () => Worker;
  /** Browser runtime only: URL of the PenguinMod VM bundle loaded inside the worker. */
  vmBundleUrl?: string | URL;
}
