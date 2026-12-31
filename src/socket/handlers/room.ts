// src/socket/handlers/room.ts

// ROOM JOIN FLOW:
// 1. Validate room exists
// 2. Add user to DB membership (upsert — idempotent)
// 3. socket.join(roomId) — adds this socket to the Socket.io room
//    (this is what makes io.to(roomId).emit() reach this socket)
// 4. Load recent messages: try Redis cache first, fall back to DB
// 5. Mark this connection online in Redis
// 6. Emit room_history to THIS socket only (not the whole room)
// 7. Emit user_joined to EVERYONE ELSE in the room

// ROOM LEAVE FLOW:
// 1. socket.leave(roomId) — removes socket from Socket.io room
// 2. Remove from online-user Redis set
// 3. Emit user_left to the room, unless the user is still there in another tab
// (We intentionally do NOT remove the DB membership on leave —
//  leave means "close this chat window", not "exit the room forever")


import { Server, Socket} from "socket.io";
import {
    ClientToServerEvents,
    ServerToClientEvents,
    SocketData,
    AckResponse,
    RoomState,
    SocketErrorCode,
} from '../../types/socket.types';
import {
    getRoomById,
    isRoomMember,
    isValidInvite,
    canManageInvites,
    getUsersByIds,
    getReadPositions,
    getUserRoomIds,
    joinRoom,
    leaveRoom,
} from "../../db/queries";
import { getLatestMessages } from "../../db/history";
import {
    PresenceEntry,
    refreshOnlineUsers,
    getOnlineUsers,
    removeOnlineUser,
} from "../../redis/cache";
import { activityChannel, openRooms } from "../channels";
import { logger } from "../../utils/logger";


type ChatSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

type ChatServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

// registerRoomHandlers
// Registers all room-related events on this socket.
export function registerRoomHandlers(socket: ChatSocket, io: ChatServer): void {
    
    // Join Room ------------------------------------------------------------------
    socket.on('join_room', async (payload, ack) => {
        // Client input is untrusted: payload and ack may both be missing
        const reply = (res: AckResponse<RoomState>) => {
            if (typeof ack === 'function') ack(res);
        };

        try {
            const roomId: unknown = payload?.roomId;
            if (typeof roomId !== 'string' || !roomId) {
                return reply({ success: false, error: SocketErrorCode.INVALID_PAYLOAD });
            }

            const user = socket.data.user;

            // 1. Verify room exists
            const room = await getRoomById(roomId);
            if (!room) {
                return reply({ success: false, error: SocketErrorCode.ROOM_NOT_FOUND });
            }

            // Private rooms: only members and people with a valid invite may enter
            if (room.isPrivate && !(await isRoomMember(user.id, roomId))) {
                const invite: unknown = payload.invite;
                if (typeof invite !== 'string' || !(await isValidInvite(roomId, invite))) {
                    return reply({ success: false, error: SocketErrorCode.NOT_A_MEMBER });
                }
            }

            // 2. persist membership(upsert)
            await joinRoom(user.id, roomId);

            // 3. socket.join(roomId)
            await socket.join([roomId, activityChannel(roomId)]);

            // 4. Load recent messages
            const history = await getLatestMessages(roomId, 50);

            // 5. Mark user as online in this room
            const presence = { roomId, userId: user.id, socketId: socket.id };
            await refreshOnlineUsers([presence]);
            const [online, reads, canInvite] = await Promise.all([
                getOnlineUsers(roomId).then(getUsersByIds),
                getReadPositions(roomId),
                room.isPrivate && canManageInvites(user.id, roomId),
            ]);

            // The client may have disconnected while we were waiting, in which case
            // the disconnect cleanup has already run. Undo the join.
            if (!socket.connected) {
                await socket.leave(roomId);
                await socket.leave(activityChannel(roomId));
                await removeOnlineUser(presence);
                return;
            }

            // 6. Send history to this socket only
            socket.emit('room_history', history);

            // 7. Notify others in the room
            socket.to(roomId).emit('user_joined', {
                roomId,
                user: {
                    id: user.id,
                    username: user.username,
                    avatar: user.avatar ?? undefined,
                },
                timestamp: new Date().toISOString(),
            });

            // 8. Ack success, with who is here and what they have read
            reply({ success: true, data: { room, online, reads, canInvite } });
            logger.info(`User ${user.username} joined room ${roomId}`);
        
        } catch (err) {
            logger.error('Join_room error:', err);
            reply({ success: false, error: SocketErrorCode.INTERNAL_ERROR});
        }
    });

    // Leave Room ----------------------------------------------------------------------------
    socket.on('leave_room', async (payload) => {
        try {
            const roomId: unknown = payload?.roomId;
            if (typeof roomId !== 'string' || !roomId) return;

            const user = socket.data.user;

            if (!openRooms(socket).includes(roomId)) return;

            // 1. Leave the Socket.io room
            await socket.leave(roomId);

            // 2. Remove from online-user
            const stillOnline = await removeOnlineUser({ roomId, userId: user.id, socketId: socket.id });
            if (stillOnline) return;

            // 3. Notify others in the room
            io.to(roomId).emit('user_left', {
                roomId,
                user: {
                    id: user.id,
                    username: user.username,
                    avatar: user.avatar ?? undefined,
                },
                timestamp: new Date().toISOString(),
            });

            logger.info(`User ${user.username} left room ${roomId}`);
        
        } catch (err) {
            logger.error('Leave_room error:', err);
        }
    });
}


// Subscribes a new connection to activity in all of its user's rooms
export async function subscribeToActivity(socket: ChatSocket): Promise<void> {
    const roomIds = await getUserRoomIds(socket.data.user.id);
    if (!socket.connected) return;
    await socket.join(roomIds.map(activityChannel));
    socket.emit('activity_ready');
}


// Extends the online status of every connection on this server.
// Called on a timer: connections that stop being refreshed expire.
export async function refreshPresence(io: ChatServer): Promise<void> {
    const entries: PresenceEntry[] = [];
    for (const socket of io.sockets.sockets.values()) {
        const user = socket.data.user;
        if (!user) continue;
        for (const roomId of openRooms(socket)) {
            entries.push({ roomId, userId: user.id, socketId: socket.id });
        }
    }
    await refreshOnlineUsers(entries);
}


// Handle Disconnection
// Must be called from 'disconnecting': by 'disconnect', socket.rooms is empty.

export async function handleDisconnect(
  socket: ChatSocket,
  io: ChatServer
): Promise<void> {
  const user = socket.data.user;
  if (!user) return;
 
  // socket.rooms is a Set of room IDs this socket was in.
  // Copy it before the first await, because Socket.io is about to empty it.
  for (const roomId of openRooms(socket)) {
 
    const stillOnline = await removeOnlineUser({ roomId, userId: user.id, socketId: socket.id });
    if (stillOnline) continue;
 
    io.to(roomId).emit('user_left', {
      roomId,
      user: { id: user.id, username: user.username, avatar: user.avatar },
      timestamp: new Date().toISOString(),
    });
  }
 
  logger.info(`Socket disconnected: ${user.username} (${socket.id})`);
}
