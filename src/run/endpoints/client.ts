/** VM-side endpoint RPC client. It never touches host resources directly. */
import { checkPolicyCall } from './grants.js';
import { fail } from './result.js';
import type { EndpointPolicy, EndpointResult, EndpointResultCode, EndpointState } from './types.js';
import { isEndpointWireMessage, type EndpointWireMessage } from './wire.js';

export interface EndpointClientOptions {
  sessionId: string;
  policy: EndpointPolicy;
  transport: (message: EndpointWireMessage) => void;
}

export class EndpointClient {
  readonly sessionId: string;
  readonly policy: EndpointPolicy;
  private transport: (message: EndpointWireMessage) => void;
  private pending = new Map<number, { resolve: (result: EndpointResult<any>) => void; op: string }>();
  private nextId = 1;
  private state: EndpointState = {
    open: 0,
    active: 0,
    draining: false,
    stopped: false,
  };
  private waiters = new Set<() => void>();
  private closed = false;
  private stopPromise: Promise<EndpointResult<any>> | null = null;

  constructor(options: EndpointClientOptions) {
    this.sessionId = options.sessionId;
    this.policy = options.policy;
    this.transport = options.transport;
  }

  get openResources(): number {
    return this.state.open;
  }

  get activeWork(): number {
    return this.state.active;
  }

  get draining(): boolean {
    return this.state.draining;
  }

  get stopped(): boolean {
    return this.state.stopped;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  call(op: string, args: unknown[] = []): Promise<EndpointResult<any>> {
    if (this.closed) return Promise.resolve(fail('closed', 'The run session is closed'));
    const grantError = checkPolicyCall(this.policy, op, args);
    if (grantError) {
      this.emitLocalError(op, grantError.code, grantError.message);
      return Promise.resolve(fail(grantError.code, grantError.message));
    }
    const id = this.nextId++;
    const message: EndpointWireMessage = {
      type: 'endpoint',
      action: 'call',
      session: this.sessionId,
      id,
      op,
      args,
    };
    return new Promise((resolve) => {
      this.pending.set(id, { resolve, op });
      try {
        this.transport(message);
      } catch (error: any) {
        this.pending.delete(id);
        resolve(fail('unavailable', String(error?.message ?? 'Could not reach the endpoint host')));
      }
    });
  }

  /** Ask the broker to stop listeners, drain work and close the session. */
  stop(): Promise<EndpointResult<any>> {
    if (this.stopPromise) return this.stopPromise;
    if (this.closed) {
      this.stopPromise = Promise.resolve(fail('closed', 'The run session is closed'));
      return this.stopPromise;
    }
    this.stopPromise = this.call('$stop', []);
    return this.stopPromise;
  }

  handleMessage(raw: unknown): void {
    if (!isEndpointWireMessage(raw)) return;
    const message = raw;
    if (message.session !== this.sessionId) return;
    if (message.action === 'reply') {
      if (message.state) this.applyState(message.state);
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        pending.resolve(message.result);
      }
      this.wake();
    } else if (message.action === 'state') {
      this.applyState(message.state);
      this.wake();
    }
  }

  /** Resolve on the next broker message, or after `timeoutMs`. */
  waitForActivity(timeoutMs = 0): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
      if (timeoutMs > 0) timer = setTimeout(done, timeoutMs);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.resolve(fail('closed', 'The run session has ended'));
    }
    this.wake();
  }

  private applyState(state: EndpointState): void {
    this.state = {
      open: Math.max(0, Number(state.open) || 0),
      active: Math.max(0, Number(state.active) || 0),
      draining: Boolean(state.draining),
      stopped: Boolean(state.stopped),
    };
  }

  private emitLocalError(operation: string, code: EndpointResultCode, message: string): void {
    // Report the precheck failure to the host so its event stream and result
    // summary include it. The host still re-checks every call.
    try {
      this.transport({
        type: 'endpoint',
        action: 'local-error',
        session: this.sessionId,
        operation,
        code,
        message,
      });
    } catch {
      // Observers must not break endpoint work.
    }
  }

  private wake(): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) waiter();
  }
}
