import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { HttpError } from '../lib/http.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(user: AuthUser, secret: string) {
  return jwt.sign({ sub: user.id, email: user.email, name: user.name }, secret, { expiresIn: '7d' });
}

export function requireAuth(secret: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return next(new HttpError(401, 'Missing bearer token'));
    try {
      const payload = jwt.verify(header.slice(7), secret) as jwt.JwtPayload;
      req.user = { id: payload.sub!, email: payload.email, name: payload.name };
      next();
    } catch {
      next(new HttpError(401, 'Invalid or expired token'));
    }
  };
}
