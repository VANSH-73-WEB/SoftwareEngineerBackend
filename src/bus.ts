import { EventEmitter } from 'events';
// In-process pub/sub used to fan out order events to SSE clients.
export const bus = new EventEmitter();
bus.setMaxListeners(0);
export const orderChannel = (id: string) => `order:${id}`;
