// src/db/queries.ts
// This file contains all the database query functions using Prisma Client. 
// It also includes type mapping to convert Prisma models into the DTOs expected by the socket events.

import { randomBytes }    from 'crypto';
import { prisma }         from './prisma';
import { MessageDTO, UserDTO, RoomDTO, RoomState, MessageType } from '../types/socket.types';
import { logger }         from '../utils/logger';

// Payload type helpers ----------------------------------------------

const _roomWithCountQuery = () =>
  prisma.room.findFirst({
    include: { _count: { select: { members: true } } },
  });

const _membershipWithRoomQuery = () =>
  prisma.roomMember.findFirst({
    include: {
      room: {
        include: { _count: { select: { members: true } } },
      },
    },
  });

type RoomWithCount      = NonNullable<Awaited<ReturnType<typeof _roomWithCountQuery>>>;
type MembershipWithRoom = NonNullable<Awaited<ReturnType<typeof _membershipWithRoomQuery>>>;

// Type mapper helpers ------------------------------------------------- 

function toMessageDTO(msg: {
  id: string;
  content: string;
  type: string;
  createdAt: Date;
  roomId: string;
  sender: { id: string; username: string; avatar: string | null };
}): MessageDTO {
  return {
    id:        msg.id,
    roomId:    msg.roomId,
    content:   msg.content,
    type:      msg.type as MessageType,
    createdAt: msg.createdAt.toISOString(),
    sender: {
      id:       msg.sender.id,
      username: msg.sender.username,
      avatar:   msg.sender.avatar ?? undefined,
    },
  };
}

function toRoomDTO(room: RoomWithCount): RoomDTO {
  return {
    id:          room.id,
    name:        room.name,
    description: room.description ?? undefined,
    isPrivate:   room.isPrivate,
    memberCount: room._count.members,
  };
}

// Messages ------------------------------------------------ 

export async function persistMessage(
  senderId: string,
  roomId:   string,
  content:  string,
  type:     MessageType = MessageType.TEXT
): Promise<MessageDTO> {
  const msg = await prisma.message.create({
    data: { senderId, roomId, content, type },
    include: {
      sender: { select: { id: true, username: true, avatar: true } },
    },
  });
  return toMessageDTO(msg);
}

export async function getRoomHistory(
  roomId:  string,
  limit:   number = 50,
  cursor?: string
): Promise<MessageDTO[]> {
  let cursorDate: Date | undefined;

  if (cursor) {
    const pivot = await prisma.message.findUnique({
      where:  { id: cursor },
      select: { createdAt: true },
    });
    cursorDate = pivot?.createdAt;
  }

  const messages = await prisma.message.findMany({
    where: {
      roomId,
      ...(cursorDate ? { createdAt: { lt: cursorDate } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take:    limit,
    include: {
      sender: { select: { id: true, username: true, avatar: true } },
    },
  });

  return messages.reverse().map(toMessageDTO);
}

// Rooms ---------------------------------------------------------------------- 

export async function isRoomMember(userId: string, roomId: string): Promise<boolean> {
  const membership = await prisma.roomMember.findUnique({
    where: { userId_roomId: { userId, roomId } },
  });
  return !!membership;
}

export async function joinRoom(userId: string, roomId: string): Promise<void> {
  await prisma.roomMember.upsert({
    where:  { userId_roomId: { userId, roomId } },
    create: { userId, roomId },
    update: {},
  });
}

export async function leaveRoom(userId: string, roomId: string): Promise<void> {
  await prisma.roomMember.deleteMany({ where: { userId, roomId } });
}

export async function getAllRooms(): Promise<RoomDTO[]> {
  const rooms = await prisma.room.findMany({
    include: { _count: { select: { members: true } } },
  });
  return rooms.map((room: RoomWithCount) => toRoomDTO(room));
}

export async function getRoomById(roomId: string): Promise<RoomDTO | null> {
  const room = await prisma.room.findUnique({
    where:   { id: roomId },
    include: { _count: { select: { members: true } } },
  });
  if (!room) return null;
  return toRoomDTO(room);
}

export async function getUserRoomIds(userId: string): Promise<string[]> {
  const memberships = await prisma.roomMember.findMany({ where: { userId }, select: { roomId: true } });
  return memberships.map((m) => m.roomId);
}

// Messages from others since the user's last read message, or since they joined.
// Stops counting at 100 per room, so a long absence stays cheap.
async function getUnreadCounts(userId: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<{ roomId: string; unread: number }[]>`
    SELECT rm."roomId", u.unread
    FROM room_members rm
    LEFT JOIN read_receipts rr ON rr."userId" = rm."userId" AND rr."roomId" = rm."roomId"
    LEFT JOIN messages seen    ON seen.id = rr."messageId" AND seen."roomId" = rm."roomId"
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS unread FROM (
        SELECT 1 FROM messages m
        WHERE m."roomId" = rm."roomId"
          AND m."createdAt" > COALESCE(seen."createdAt", rm."joinedAt")
          AND m."senderId" <> rm."userId"
        LIMIT 100
      ) capped
    ) u
    WHERE rm."userId" = ${userId}`;
  return new Map(rows.map((r) => [r.roomId, r.unread]));
}

export async function getUserRooms(userId: string): Promise<RoomDTO[]> {
  const unread = getUnreadCounts(userId);
  const memberships = prisma.roomMember.findMany({
    where:   { userId },
    include: {
      room: {
        include: { _count: { select: { members: true } } },
      },
    },
    orderBy: { joinedAt: 'desc' },
  });
  const [counts, rows] = await Promise.all([unread, memberships]);
  return rows.map((m: MembershipWithRoom) => ({ ...toRoomDTO(m.room), unread: counts.get(m.roomId) ?? 0 }));
}

// Invites ----------------------------------------------------------------------

export async function canManageInvites(userId: string, roomId: string): Promise<boolean> {
  const membership = await prisma.roomMember.findUnique({
    where:  { userId_roomId: { userId, roomId } },
    select: { role: true },
  });
  return membership?.role === 'OWNER' || membership?.role === 'ADMIN';
}

// Returns the room's invite code, creating it if needed. With reset, a new code
// replaces the old one, which stops working.
export async function getInviteCode(roomId: string, reset: boolean): Promise<string> {
  const code = randomBytes(16).toString('base64url');
  const invite = await prisma.roomInvite.upsert({
    where:  { roomId },
    create: { roomId, code },
    update: reset ? { code, createdAt: new Date() } : {},
  });
  return invite.code;
}

export async function isValidInvite(roomId: string, code: string): Promise<boolean> {
  return (await prisma.roomInvite.count({ where: { roomId, code } })) > 0;
}

// Read receipts ---------------------------------------------------------------- 

export async function upsertReadReceipt(
  userId:    string,
  roomId:    string,
  messageId: string
): Promise<void> {
  await prisma.readReceipt.upsert({
    where:  { userId_roomId: { userId, roomId } },
    create: { userId, roomId, messageId },
    update: { messageId },
  });
}

export async function getReadPositions(roomId: string): Promise<RoomState['reads']> {
  const receipts = await prisma.readReceipt.findMany({
    where:   { roomId },
    orderBy: { updatedAt: 'desc' },
    take:    50,
    select:  { messageId: true, user: { select: { id: true, username: true, avatar: true } } },
  });
  return receipts.map((r) => ({
    messageId: r.messageId,
    user: { ...r.user, avatar: r.user.avatar ?? undefined },
  }));
}

// Users ----------------------------------------------------------------------- 

export async function getUsersByIds(ids: string[]): Promise<UserDTO[]> {
  const users = await prisma.user.findMany({
    where:  { id: { in: ids } },
    select: { id: true, username: true, avatar: true },
  });
  return users.map((u) => ({ ...u, avatar: u.avatar ?? undefined }));
}

export async function getUserById(userId: string): Promise<UserDTO | null> {
  const user = await prisma.user.findUnique({
    where:  { id: userId },
    select: { id: true, username: true, avatar: true },
  });
  if (!user) return null;
  return { id: user.id, username: user.username, avatar: user.avatar ?? undefined };
}