import { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pool } from '../db';
import { signToken } from '../auth';
import { AppError, unauthorized } from '../errors';

const Register = z.object({
  email: z.string().email(), password: z.string().min(8), name: z.string().min(1),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
}).refine((v) => v.role !== 'restaurant' || (v.lat !== undefined && v.lng !== undefined), { message: 'restaurants need lat and lng' });



export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', async (req, reply) => {
    const b = Register.parse(req.body);
    const hash = await bcrypt.hash(b.password, 10);
    try {
      const r = await pool.query(
        
        `INSERT INTO users(email,password_hash,role,name,lat,lng,capacity) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,email,role,name`,
        [b.email.toLowerCase(), hash, b.role, b.name, b.lat ?? null, b.lng ?? null, b.capacity ?? 2]);
      const u = r.rows[0];
      return reply.code(201).send({ token: signToken({ sub: u.id, role: u.role }), user: u });
    } catch (e: any) {
      if (e.code === '23505') throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
      throw e;
    }
  });

  app.post('/api/auth/login', async (req) => {
    const b = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const r = await pool.query('SELECT id,email,role,name,password_hash FROM users WHERE email=$1', [b.email.toLowerCase()]);
    const u = r.rows[0];
    if (!u || u.password_hash === '!' || !(await bcrypt.compare(b.password, u.password_hash))) throw unauthorized('Invalid credentials');
    return { token: signToken({ sub: u.id, role: u.role }), user: { id: u.id, email: u.email, role: u.role, name: u.name } };
  });

  app.get('/api/restaurants', async () => {
    const r = await pool.query(`SELECT id,name,lat,lng FROM users WHERE role='restaurant' ORDER BY created_at DESC LIMIT 100`);
    return { restaurants: r.rows };
  });
}
