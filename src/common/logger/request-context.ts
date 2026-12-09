import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';

export interface RequestContextData {
  requestId: string;
  userId?: string | number;
  userRole?: string;
  customerId?: string | number;
  method?: string;
  path?: string;
}

const storage = new AsyncLocalStorage<RequestContextData>();

export function generateCorrelationId(prefix = 'req'): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function runWithRequestContext<T>(data: RequestContextData, fn: () => T): T {
  return storage.run(data, fn);
}

export function getRequestContext(): RequestContextData | undefined {
  return storage.getStore();
}

export function updateRequestContext(partial: Partial<RequestContextData>): void {
  const store = storage.getStore();
  if (store) {
    Object.assign(store, partial);
  }
}
