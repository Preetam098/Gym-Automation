import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { parse } from './domain.js';

const derive = promisify(scrypt);
const sessionDays = 1;
const cookie = 'gym_owner_session';
export const digest = secret => createHash('sha256').update(secret).digest('hex');
export const credentials = z.strictObject({ email: z.email().max(254), password: z.string().min(14).max(128) });

export async function hashPassword(password) {
  const salt = randomBytes(24).toString('hex');
  return { salt, key: (await derive(password, salt, 64)).toString('hex') };
}

export async function matches(password, stored) {
  const calculated = await derive(password, stored?.salt ?? 'missing-user-constant', 64);
  return timingSafeEqual(calculated, stored ? Buffer.from(stored.key, 'hex') : Buffer.alloc(64));
}

export async function createGymUser(users, gymId, body, role, staffLimit) {
  const account = parse(credentials, body);
  const user = { _id: new ObjectId(), gymId, email: account.email.toLowerCase(), role,
    password: await hashPassword(account.password), createdAt: new Date(), updatedAt: new Date() };
  for (;;) {
    if (staffLimit !== undefined) {
      const existing = await users.find({gymId,role:'staff'},{projection:{staffSlot:1}}).toArray();
      if(existing.length>=staffLimit) throw new HttpError(409,'This gym reached its subscription staff limit.');
      const occupied=new Set(existing.map(row=>row.staffSlot).filter(slot=>slot!==undefined));
      for(let slot=0;slot<staffLimit;slot++) {
        if(!occupied.has(slot)) {user.staffSlot=slot;break;}
      }
    }
    try {
      await users.insertOne(user);
      return publicUser(user);
    } catch (error) {
      if(error.code!==11000) throw error;
      if(error.keyPattern?.staffSlot && staffLimit!==undefined) continue;
      throw new HttpError(409, 'This login email is already registered.');
    }
  }
}

export function publicUser(user) {
  return { id: user._id.toString(), email: user.email, role: user.role, disabled: Boolean(user.disabledAt) };
}

export function ownerAuth({ users, sessions, store, secure = true }) {
  const failures = new Map();
  const options = { secure, httpOnly: true, sameSite: 'strict', path: '/api/owner' };
  function sessionId(req) {
    const raw = (req.headers.cookie ?? '').split(/;\s*/).find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    return /^[a-f0-9]{64}$/.test(raw ?? '') ? digest(raw) : null;
  }

  return {
    async login(req, res) {
      const { email, password } = parse(credentials, req.body);
      const key = req.ip;
      const now = Date.now();
      for (const [ip, entry] of failures) if (entry.until <= now) failures.delete(ip);
      const entry = failures.get(key) ?? { count: 0, until: now + 5 * 60_000 };
      if (entry.count >= 15 || (!failures.has(key) && failures.size >= 1000)) {
        throw new HttpError(429, 'Too many login attempts. Try again in five minutes.');
      }
      entry.count++;
      failures.set(key, entry);
      const user = await users.findOne({ email: email.toLowerCase() });
      if (!await matches(password, user?.password) || !user || user.needsSetup || user.disabledAt || !await store.gym(user.gymId)) {
        throw new HttpError(401, 'Gym login failed.');
      }
      failures.delete(key);
      await users.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date(now) } });
      const id = sessionId(req);
      if (id) await sessions.deleteOne({ _id: id });
      const token = randomBytes(32).toString('hex');
      const maxAge = sessionDays * 86_400_000;
      await sessions.insertOne({ _id: digest(token), userId: user._id, gymId: user.gymId,
        authVersion: user.authVersion ?? 0, expiresAt: new Date(now + maxAge) });
      res.cookie(cookie, token, { ...options, maxAge }).json({ user: publicUser(user) });
    },
    async session(req, _res, next) {
      const id = sessionId(req);
      const session = id && await sessions.findOne({ _id: id, expiresAt: { $gt: new Date() } });
      const user = session && await users.findOne({ _id: session.userId, gymId: session.gymId });
      const gym = user && !user.disabledAt && !user.needsSetup && (user.authVersion ?? 0) === (session.authVersion ?? 0)
        && await store.gym(user.gymId);
      if (!gym || !['owner', 'staff'].includes(user.role)) throw new HttpError(401, 'Gym login required.');
      req.owner = { ...publicUser(user), gymId: user.gymId, gym };
      next();
    },
    async logout(req, res) {
      const id = sessionId(req);
      if (id) await sessions.deleteOne({ _id: id });
      res.clearCookie(cookie, options).status(204).end();
    },
  };
}

export function authenticateIntegration(state, header) {
  const secret = /^Bearer ([a-zA-Z0-9_-]{32,128})$/.exec(header ?? '')?.[1];
  const expected = state.connection?.integrationHash;
  if (!secret || !expected || !timingSafeEqual(Buffer.from(digest(secret), 'hex'), Buffer.from(expected, 'hex'))) {
    throw new HttpError(401, 'Gym integration authorization required.');
  }
}
