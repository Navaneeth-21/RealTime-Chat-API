/*** src/middleware/auth.ts

 * 2 AUTH CONTEXTS:
 * 1. HTTP middleware - for Express REST routes
 * 2. WebSocket middleware - for socket.io connections

**/


import { Request, Response, NextFunction } from 'express';
import { Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger';

import {
  JWTPayload,
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData,
} from '../types/socket.types';

// Extend Express Request globally
declare global {
  namespace Express {
    interface Request {
      user?: JWTPayload;
    }
  }
}

// There is deliberately no fallback: a known default would let anyone forge tokens.
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret?.trim()) {
    throw new Error('JWT_SECRET environment variable is not set');
  }
  return secret;
}

// -------------- HTTP AUTH MIDDLEWARE --------------------
export function httpAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

    if (!token) {
      res.status(401).json({ error: 'Unauthorized' });
      return;                    
    }

    const payload = jwt.verify(
      token,
      getJwtSecret()
    ) as JWTPayload;

    req.user = payload;
    next();
  } catch (err) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
}

// -------------- SOCKET AUTH MIDDLEWARE --------------------
export function socketAuthMiddleware(
  socket: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>,
  next: (err?: Error) => void
): void {
  try {
    let token: string | undefined;

    // Never log the token, handshake headers or JWT secret here.

    // 1. From auth object
    if (socket.handshake.auth?.token) {
      token = socket.handshake.auth.token as string;
    }
    // 2. From Authorization header
    else if (socket.handshake.headers.authorization) {
      const header = socket.handshake.headers.authorization as string;
      token = header.startsWith('Bearer ') ? header.slice(7) : header;
    }
    // 3. From query parameter 
    else if (socket.handshake.query.token) {
      token = socket.handshake.query.token as string;
    }

    if (!token) {
      logger.warn('No token found in any location');
      return next(new Error('Unauthorized'));
    }

    // Clean Bearer prefix
    token = token.startsWith('Bearer ') ? token.slice(7) : token;

    // Verify JWT
    const payload = jwt.verify(
      token,
      getJwtSecret()
    ) as JWTPayload;

    socket.data.user = {
      id: payload.id,
      username: payload.username,
      email: payload.email,
      avatar: payload.avatar,
    };

    next();

  } catch (err: any) {
  logger.warn(`Socket auth failed: ${err.message}`);
  next(new Error('Unauthorized'));
}
}

// ---------- TOKEN GENERATOR -----------------------------------------------------------
export function generateToken(payload: Omit<JWTPayload, 'iat' | 'exp'>): string {
  return jwt.sign(payload, getJwtSecret(), { 
    expiresIn: "7d" 
  });
}