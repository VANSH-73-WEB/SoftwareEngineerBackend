import jwt from 'jsonwebtoken';
import { FastifyRequest } from 'fastify';
import { config } from './config';
import { forbidden, unauthorized } from './errors';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type AuthUser = { sub: string; role: Role };
declare module 'fastify' { interface FastifyRequest { user?: AuthUser; rawBody?: string } }

export const signToken = (u: AuthUser) => jwt.sign(u, config.jwtSecret, { expiresIn: '7d' });

export function userFromRequest(req: FastifyRequest, allowQueryToken = false): AuthUser | null {
  let token: string | undefined;
  const h = req.headers.authorization;
  if (h && h.startsWith('Bearer ')) token = h.slice(7);
  else if (allowQueryToken) token = (req.query as any)?.token;
  if (!token) return null;
  try {
    const p = jwt.verify(token, config.jwtSecret) as any;
    return { sub: p.sub, role: p.role };
  } catch { return null; }
}

export function requireAuth(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const u = userFromRequest(req);
    if (!u) throw unauthorized();
    if (roles.length && !roles.includes(u.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
    req.user = u;
  };
}
