/** Wire messages between the endpoint client (VM side) and broker (host side). */
import type { EndpointResult, EndpointState } from './types.js';

export interface EndpointCallMessage {
  type: 'endpoint';
  action: 'call';
  session: string;
  id: number;
  op: string;
  args: unknown[];
}

export interface EndpointReplyMessage {
  type: 'endpoint';
  action: 'reply';
  session: string;
  id: number;
  result: EndpointResult<any>;
  state?: EndpointState;
}

export interface EndpointStateMessage {
  type: 'endpoint';
  action: 'state';
  session: string;
  state: EndpointState;
}

export interface EndpointLocalErrorMessage {
  type: 'endpoint';
  action: 'local-error';
  session: string;
  operation: string;
  code: string;
  message: string;
}

export type EndpointWireMessage =
  EndpointCallMessage | EndpointReplyMessage | EndpointStateMessage | EndpointLocalErrorMessage;

export function isEndpointWireMessage(value: unknown): value is EndpointWireMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return message.type === 'endpoint' && typeof message.action === 'string' && typeof message.session === 'string';
}
