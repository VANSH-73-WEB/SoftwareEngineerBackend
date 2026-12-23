import bcrypt from 'bcryptjs';
import { pool } from './db';
import { config } from './config';

export async function seed() {
  const add = async (email: string, pw: string, role: string, name: string, lat?: number, lng?: number, cap = 2) => {
    const hash = await bcrypt.hash(pw, 10);
    await pool.query(
      `INSERT INTO users(email,password_hash,role,name,lat,lng,capacity) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING`,
      [email, hash, role, name, lat ?? null, lng ?? null, cap]);
  };
  await add(config.adminEmail, config.adminPassword, 'admin', 'Admin');
  if (config.seedDemo) {
    await add('customer@demo.com', 'Passw0rd!', 'customer', 'Demo Customer', 28.367, 79.43);
    await add('restaurant@demo.com', 'Passw0rd!', 'restaurant', 'Demo Restaurant', 28.36, 79.42);
    await add('rider@demo.com', 'Passw0rd!', 'rider', 'Demo Rider', 28.361, 79.421, 2);
  }
}
