/**
 * Page <-> worker message protocol for the browser runtime.
 *
 * Both sides import these values so the page can reject an older worker
 * before it runs a request that the worker cannot honor.
 */
export const WEB_WORKER_PROTOCOL = 2;

export const WEB_WORKER_FEATURES = {
  exactTestSelection: true,
  vmBundleUrl: true,
} as const;
