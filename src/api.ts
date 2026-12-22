/** Public `test()`, `run()` and host adapter entry points. Runtime loads lazily. */
import type { FileSet } from './project-files.js';
import type { ExecutionOptions } from './runtime/options.js';
import type { EndpointHostAdapter } from './run/endpoints/types.js';

async function runtime(): Promise<{
  testProject(files: FileSet, options?: ExecutionOptions): Promise<any>;
  runProject(files: FileSet, options?: ExecutionOptions): Promise<any>;
  runExecutionChild?: () => void;
  createNodeEndpointHost?: (options?: any) => EndpointHostAdapter;
}> {
  return import('#fx-runtime');
}

/** Run project tests in the correct runtime for this host. */
export async function test(files: FileSet, options: ExecutionOptions = {}): Promise<any> {
  const selected = await runtime();
  return selected.testProject(files, options);
}

/** Run a project's run entry in the correct runtime for this host. */
export async function run(files: FileSet, options: ExecutionOptions = {}): Promise<any> {
  const selected = await runtime();
  return selected.runProject(files, options);
}

/**
 * Create a Node host adapter for endpoint HTTP, network, filesystem and custom
 * operations. The adapter stays on the caller side and is passed as
 * `endpointHost` to `run()`.
 */
export async function createNodeEndpointHost(options: any = {}): Promise<EndpointHostAdapter> {
  const selected = await runtime();
  if (typeof selected.createNodeEndpointHost !== 'function')
    throw new Error('Node endpoint host adapters are not available in this runtime');
  return selected.createNodeEndpointHost(options);
}

/** Start the Node execution child listener in the current process. */
export async function runExecutionChild(): Promise<void> {
  const selected = await runtime();
  if (typeof selected.runExecutionChild !== 'function')
    throw new Error('The execution child runtime is not available in this runtime');
  selected.runExecutionChild();
}
