export interface TenantContext {
  tenantId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenantId?: string;
  }
}

export const localTenant: TenantContext = { tenantId: 'default' };

export function requestTenant(request: { tenantId?: string }): TenantContext {
  return request.tenantId === undefined ? localTenant : { tenantId: request.tenantId };
}

export function validateTenantId(tenantId: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenantId)
      || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(tenantId)) {
    throw new Error('Invalid tenant ID');
  }
}
