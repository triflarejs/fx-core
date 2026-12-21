/** Shared option types for `test()` and `run()`. */
import type { EndpointGrants, EndpointHostAdapter, EndpointLimits, RunMode } from '../run/endpoints/types.js';

export interface SecurityOptions {
  network?: boolean;
  filesystem?: boolean;
  extensions?: 'sandboxed' | 'unsandboxed';
}

export type PromptInput = string | string[] | Record<string, string> | ((message: string) => string | Promise<string>);

export interface ExecutionOptions {
  filter?: string;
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
}
