import { io, Socket } from 'socket.io-client';

export interface User { id: string; username: string; avatar?: string }
export interface Session { token: string; user: User }
export interface Room { id: string; name: string; description?: string; isPrivate: boolean; memberCount: number; unread?: number }
export interface Message { id: string; roomId: string; content: string; createdAt: string; sender: User }
export interface RoomState { room: Room; online: User[]; canInvite: boolean; reads: { user: User; messageId: string }[] }
export type Ack<T> = { success: boolean; data?: T; error?: string };

const BASE = import.meta.env.VITE_API_URL || '';
const STORAGE_KEY = 'twang-session';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function request<T>(path: string, options: { token?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method: options.body ? 'POST' : 'GET',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Can’t reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => null);
  if (res.ok && data) return data as T;
  if (res.status === 429) {
    const minutes = Math.ceil((data?.retryAfter ?? 60) / 60);
    throw new ApiError(429, `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
  }
  if (!data || res.status >= 500) throw new ApiError(res.status, 'The server had a problem. Try again in a moment.');
  throw new ApiError(res.status, data.error ?? 'That didn’t work. Try again.');
}

export const login = (email: string, password: string) =>
  request<Session>('/auth/login', { body: { email, password } });
export const register = (email: string, username: string, password: string) =>
  request<Session>('/auth/register', { body: { email, username, password } });
export const listRooms = (token: string) => request<{ rooms: Room[] }>('/rooms', { token });
export const createRoom = (token: string, body: { name: string; description?: string; isPrivate: boolean }) =>
  request<{ room: Room }>('/rooms', { token, body });
export const inviteCode = (token: string, roomId: string, reset: boolean) =>
  request<{ code: string }>(`/rooms/${encodeURIComponent(roomId)}/invite`, { token, body: { reset } });
export const olderMessages = (token: string, roomId: string, cursor: string) =>
  request<{ messages: Message[]; hasMore: boolean }>(
    `/rooms/${encodeURIComponent(roomId)}/messages?cursor=${encodeURIComponent(cursor)}`, { token });

export const connect = (token: string): Socket =>
  io(BASE || window.location.origin, { auth: { token }, transports: ['websocket', 'polling'] });

export function loadSession(): Session | null {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'); } catch { return null; }
}
export function saveSession(session: Session | null): void {
  if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  else localStorage.removeItem(STORAGE_KEY);
}

const COLOURS = ['#ffb627', '#4fcfa5', '#ff8fb1', '#6cb6ff', '#b79cff', '#ff8a6b'];

// The same person always gets the same colour
export function colourOf(userId: string): string {
  let hash = 0;
  for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLOURS[hash % COLOURS.length];
}

export interface RoomRef { id: string; invite?: string }

// Accepts a full room link or just the ID
export function parseRoomLink(text: string): RoomRef | null {
  const [path, query] = text.trim().replace(/^.*#\/room\//, '').split('?');
  const id = path.replace(/[/#].*$/, '');
  return id ? { id, invite: new URLSearchParams(query).get('invite') ?? undefined } : null;
}
export const roomHash = ({ id, invite }: RoomRef) =>
  `#/room/${id}${invite ? `?invite=${encodeURIComponent(invite)}` : ''}`;
export const roomLink = (room: RoomRef) => `${location.origin}${location.pathname}${roomHash(room)}`;

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    window.prompt('Copy this link', text);
    return false;
  }
}
