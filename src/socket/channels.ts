// src/socket/channels.ts

// Besides the chat rooms a socket has open, it is in one activity channel for every
// room its user is a member of. That is how clients hear about new messages in
// rooms they don't have open. Being in one does not count as being in the room.

import { Socket } from 'socket.io';

const ACTIVITY_PREFIX = 'activity:';

export const activityChannel = (roomId: string) => `${ACTIVITY_PREFIX}${roomId}`;

// The chat rooms this socket has open
export function openRooms(socket: Pick<Socket, 'id' | 'rooms'>): string[] {
    return [...socket.rooms].filter((id) => id !== socket.id && !id.startsWith(ACTIVITY_PREFIX));
}
