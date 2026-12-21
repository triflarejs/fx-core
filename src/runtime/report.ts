/** Structured failure results for errors raised before the VM starts. */
export function testFailureReport(message: string): any {
  const diagnostic = { file: null, message };
  return {
    dir: '/',
    version: '',
    startTime: new Date().toISOString(),
    durationMs: 0,
    files: [],
    tests: [],
    diagnostics: [diagnostic],
    counts: {
      files: 0,
      passedFiles: 0,
      failedFiles: 0,
      errorFiles: 0,
      tests: 0,
      passed: 0,
      failed: 0,
      errors: 0,
      pending: 0,
    },
    ok: false,
    exitCode: 2,
  };
}

export function runFailureResult(message: string, name = 'RunError'): any {
  return {
    dir: '/',
    version: '',
    startTime: new Date().toISOString(),
    durationMs: 0,
    seed: 0,
    ticks: 0,
    files: [],
    prints: [],
    output: [],
    errors: [message],
    warnings: [],
    prompts: [],
    error: { name, message },
    ok: false,
    exitCode: 2,
  };
}
