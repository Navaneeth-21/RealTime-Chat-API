import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Socket } from 'socket.io-client';
import { Ack, Message, Room, RoomState, Session, User, olderMessages } from './api';

export interface ThreadMessage extends Message {
  key: string;                       // stays the same when a pending message is confirmed
  status: 'sent' | 'sending' | 'failed';
  problem?: string;
  live: boolean;                     // arrived while the room was open
}

const PAGE = 50; // messages the server sends on join, and per page
const TIMEOUT = 8000;
const TYPING_EXPIRES = 5000;

const JOIN_ERRORS: Record<string, string> = {
  ROOM_NOT_FOUND: 'This room doesn’t exist. Check the link, or ask for a new one.',
  INVALID_PAYLOAD: 'This room doesn’t exist. Check the link, or ask for a new one.',
  NOT_A_MEMBER: 'This room is private. Ask its owner for an invite link.',
  RATE_LIMITED: 'You’re switching rooms too quickly. Wait a few seconds, then try again.',
};

const fromServer = (m: Message, live: boolean): ThreadMessage => ({ ...m, key: m.id, status: 'sent', live });

// The room the user is looking at now, so a late join reply knows whether to leave again
let currentRoom: string | null = null;

interface Options {
  roomId: string;
  invite?: string;
  session: Session;
  socket: Socket;
  onJoined: () => void;
  onInviteUsed: (roomId: string) => void;
}

export function useRoom({ roomId, invite, session, socket, onJoined, onInviteUsed }: Options) {
  const [room, setRoom] = useState<Room | null>(null);
  const [joinError, setJoinError] = useState('');
  const [canInvite, setCanInvite] = useState(false);
  const currentInvite = useRef(invite);
  currentInvite.current = invite;
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [online, setOnline] = useState<User[]>([]);
  const [reads, setReads] = useState<Map<string, string>>(new Map());
  const [typing, setTyping] = useState<Map<string, string>>(new Map());
  const [people, setPeople] = useState<Map<string, User>>(new Map());
  const timers = useRef(new Map<string, number>());
  const me = session.user;

  const know = useCallback((users: User[]) =>
    setPeople((prev) => new Map([...prev, ...users.map((u) => [u.id, u] as const)])), []);

  const stopTyping = useCallback((userId: string) => {
    clearTimeout(timers.current.get(userId));
    timers.current.delete(userId);
    setTyping((prev) => {
      if (!prev.has(userId)) return prev;
      const next = new Map(prev);
      next.delete(userId);
      return next;
    });
  }, []);

  const join = useCallback(() => {
    setJoinError('');
    const code = currentInvite.current;
    socket.timeout(TIMEOUT).emit('join_room', { roomId, invite: code }, (err: Error | null, res?: Ack<RoomState>) => {
      if (currentRoom !== roomId) {
        if (res?.success) socket.emit('leave_room', { roomId });
        return;
      }
      if (err) { if (socket.connected) setJoinError('The room didn’t open in time. Try again.'); return; }
      if (!res?.success || !res.data) {
        setJoinError(code && res?.error === 'NOT_A_MEMBER' ? 'This invite link no longer works. Ask for a new one.'
          : JOIN_ERRORS[res?.error ?? ''] ?? 'The room couldn’t be opened. Try again.');
        return;
      }
      setRoom(res.data.room);
      setCanInvite(res.data.canInvite);
      if (code) onInviteUsed(roomId);
      setOnline(res.data.online);
      know([...res.data.online, ...res.data.reads.map((r) => r.user)]);
      setReads(new Map(res.data.reads.map((r) => [r.user.id, r.messageId])));
      onJoined();
    });
  }, [roomId, socket, know, onJoined, onInviteUsed]);

  // Turned away, then opened an invite link for the same room
  useEffect(() => {
    if (invite && joinError) join();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invite]);

  useEffect(() => {
    currentRoom = roomId;

    // After a reconnect this replaces the thread, except for unconfirmed messages
    const onHistory = (history: Message[]) => {
      if (history.length && history[0].roomId !== roomId) return;
      setMessages((prev) => {
        const known = new Map(prev.map((m) => [m.id, m]));
        return [
          ...history.map((m) => known.get(m.id) ?? fromServer(m, false)),
          ...prev.filter((m) => m.status !== 'sent'),
        ];
      });
      setHasMore(history.length >= PAGE);
      know(history.map((m) => m.sender));
    };
    const onMessage = (message: Message) => {
      if (message.roomId !== roomId) return;
      stopTyping(message.sender.id);
      know([message.sender]);
      setMessages((prev) => confirm(prev, message, me.id));
    };
    const onUserJoined = (e: { roomId: string; user: User }) => {
      if (e.roomId !== roomId) return;
      know([e.user]);
      onJoined(); // they may be a new member, so refresh the member count
      setOnline((prev) => (prev.some((u) => u.id === e.user.id) ? prev : [...prev, e.user]));
    };
    const onUserLeft = (e: { roomId: string; user: User }) => {
      if (e.roomId !== roomId) return;
      stopTyping(e.user.id);
      setOnline((prev) => prev.filter((u) => u.id !== e.user.id));
    };
    const onTyping = (e: { roomId: string; userId: string; username: string; isTyping: boolean }) => {
      if (e.roomId !== roomId || e.userId === me.id) return;
      if (!e.isTyping) return stopTyping(e.userId);
      clearTimeout(timers.current.get(e.userId));
      timers.current.set(e.userId, window.setTimeout(() => stopTyping(e.userId), TYPING_EXPIRES));
      setTyping((prev) => (prev.has(e.userId) ? prev : new Map(prev).set(e.userId, e.username)));
    };
    const onRead = (e: { roomId: string; userId: string; messageId: string }) => {
      if (e.roomId === roomId) setReads((prev) => new Map(prev).set(e.userId, e.messageId));
    };

    socket.on('room_history', onHistory);
    socket.on('new_message', onMessage);
    socket.on('user_joined', onUserJoined);
    socket.on('user_left', onUserLeft);
    socket.on('user_typing', onTyping);
    socket.on('message_read', onRead);
    socket.on('connect', join);
    if (socket.connected) join();

    const pending = timers.current;
    return () => {
      currentRoom = null;
      socket.off('room_history', onHistory);
      socket.off('new_message', onMessage);
      socket.off('user_joined', onUserJoined);
      socket.off('user_left', onUserLeft);
      socket.off('user_typing', onTyping);
      socket.off('message_read', onRead);
      socket.off('connect', join);
      if (socket.connected) socket.emit('leave_room', { roomId });
      pending.forEach((id) => clearTimeout(id));
      pending.clear();
    };
  }, [roomId, socket, join, know, stopTyping, me.id, onJoined]);

  const deliver = useCallback((key: string, content: string) => {
    const fail = (problem: string) => setMessages((prev) =>
      prev.map((m) => (m.key === key && m.status === 'sending' ? { ...m, status: 'failed', problem } : m)));
    if (!socket.connected) return fail('Not sent. You’re offline.');
    socket.timeout(TIMEOUT).emit('send_message', { roomId, content }, (err: Error | null, res?: Ack<Message>) => {
      if (err) return fail('Not confirmed. Check whether it arrived before sending again.');
      if (res?.success && res.data) return setMessages((prev) => confirm(prev, res.data!, me.id, key));
      fail(res?.error === 'RATE_LIMITED' ? 'Not sent. You’re sending too fast, so wait a few seconds.'
        : res?.error === 'NOT_A_MEMBER' ? 'Not sent. You’re no longer a member of this room.' : 'Not sent.');
    });
  }, [socket, roomId, me.id]);

  const send = useCallback((content: string) => {
    const key = `pending-${crypto.randomUUID?.() ?? Math.random()}`;
    setMessages((prev) => [...prev, {
      key, id: key, roomId, content, createdAt: new Date().toISOString(), sender: me, status: 'sending', live: true,
    }]);
    deliver(key, content);
  }, [deliver, roomId, me]);

  const retry = useCallback((message: ThreadMessage) => {
    setMessages((prev) => prev.map((m) => (m.key === message.key ? { ...m, status: 'sending', problem: undefined } : m)));
    deliver(message.key, message.content);
  }, [deliver]);

  const discard = useCallback((message: ThreadMessage) =>
    setMessages((prev) => prev.filter((m) => m.key !== message.key)), []);

  const loadOlder = useCallback(async () => {
    const first = messages.find((m) => m.status === 'sent');
    if (!first || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await olderMessages(session.token, roomId, first.id);
      setMessages((prev) => {
        const known = new Set(prev.map((m) => m.id));
        return [...page.messages.filter((m) => !known.has(m.id)).map((m) => fromServer(m, false)), ...prev];
      });
      setHasMore(page.hasMore);
    } catch { /* the button stays, so it can be tried again */ }
    setLoadingOlder(false);
  }, [messages, loadingOlder, session.token, roomId]);

  return useMemo(
    () => ({ room, canInvite, joinError, join, messages, hasMore, loadingOlder, loadOlder, online, reads, typing, people, send, retry, discard }),
    [room, canInvite, joinError, join, messages, hasMore, loadingOlder, loadOlder, online, reads, typing, people, send, retry, discard],
  );
}

// Adds a message from the server. Your own messages arrive twice, as a broadcast
// and as the reply to sending, so this replaces the pending copy only once.
function confirm(prev: ThreadMessage[], message: Message, myId: string, key?: string): ThreadMessage[] {
  if (prev.some((m) => m.id === message.id)) return prev;
  const index = prev.findIndex((m) => key ? m.key === key
    : message.sender.id === myId && m.status === 'sending' && m.content === message.content);
  if (index === -1) return [...prev, fromServer(message, true)];
  const next = [...prev];
  next[index] = { ...prev[index], ...message, status: 'sent', problem: undefined };
  return next;
}
