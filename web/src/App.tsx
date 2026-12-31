import { useCallback, useEffect, useRef, useState } from 'react';
import { Socket } from 'socket.io-client';
import { ApiError, Room, Session, connect, listRooms, loadSession, parseRoomLink, roomHash, saveSession } from './api';
import { Auth } from './Auth';
import { NO_ROOMS, Sidebar } from './Sidebar';
import { RoomView } from './RoomView';
import { countLabel } from './Badge';

const roomInUrl = () => (location.hash.startsWith('#/room/') ? parseRoomLink(location.hash) : null);

const beingRead = (id: string, activeId: string | null) => id === activeId && !document.hidden;

export function App() {
  const [session, setSession] = useState(loadSession);
  const [target, setTarget] = useState(roomInUrl);

  useEffect(() => {
    const onHash = () => setTarget(roomInUrl());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const change = useCallback((next: Session | null) => {
    saveSession(next);
    setSession(next);
  }, []);

  // Once used, the invite is dropped from the address bar so that it isn't shared by accident
  const onInviteUsed = useCallback((id: string) => {
    history.replaceState(null, '', roomHash({ id }));
    setTarget(roomInUrl());
  }, []);

  if (!session) return <Auth onSession={change} invited={target !== null} />;
  return <Chat key={session.token} session={session} roomId={target?.id ?? null} invite={target?.invite}
    onInviteUsed={onInviteUsed} onSignOut={() => change(null)} />;
}

interface ChatProps {
  session: Session;
  roomId: string | null;
  invite?: string;
  onInviteUsed: (roomId: string) => void;
  onSignOut: () => void;
}

function Chat({ session, roomId, invite, onInviteUsed, onSignOut }: ChatProps) {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(true);
  const [rooms, setRooms] = useState<Room[] | null>(null);
  const [roomsError, setRoomsError] = useState('');
  const activeId = useRef(roomId);
  activeId.current = roomId;
  const me = session.user.id;

  const setUnread = useCallback((id: string, change: (unread: number) => number) =>
    setRooms((prev) => prev && prev.map((r) => (r.id === id ? { ...r, unread: change(r.unread ?? 0) } : r))), []);
  const onRead = useCallback((id: string) => setUnread(id, () => 0), [setUnread]);

  useEffect(() => {
    const next = connect(session.token);
    next.on('connect', () => setConnected(true));
    next.on('disconnect', () => setConnected(false));
    next.on('connect_error', (err) => {
      if (err.message === 'Unauthorized') onSignOut();
      else setConnected(false);
    });
    setSocket(next);
    return () => { next.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.token]);

  const refresh = useCallback(async () => {
    try {
      const { rooms: next } = await listRooms(session.token);
      // The open room is being read right now, even if the server hasn't heard yet
      setRooms(next.map((r) => (beingRead(r.id, activeId.current) ? { ...r, unread: 0 } : r)));
      setRoomsError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onSignOut();
      else setRoomsError((err as Error).message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.token]);
  useEffect(() => { refresh(); }, [refresh]);

  // Unread counts: live while connected, and reloaded when they may be out of date
  useEffect(() => {
    if (!socket) return;
    const onActivity = (e: { roomId: string; senderId: string }) => {
      if (e.senderId !== me && !beingRead(e.roomId, activeId.current)) setUnread(e.roomId, (n) => n + 1);
    };
    const onVisible = () => { if (!document.hidden) refresh(); };
    socket.on('activity_ready', refresh);
    socket.on('room_activity', onActivity);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      socket.off('activity_ready', refresh);
      socket.off('room_activity', onActivity);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [socket, refresh, setUnread, me]);

  const unread = (rooms ?? []).reduce((sum, r) => sum + (r.unread ?? 0), 0);
  const unreadElsewhere = unread - (rooms?.find((r) => r.id === roomId)?.unread ?? 0);
  useEffect(() => {
    document.title = unread ? `(${countLabel(unread)}) Twang` : 'Twang';
    return () => { document.title = 'Twang'; };
  }, [unread]);

  return (
    <div className="chat" data-room={roomId ? 'open' : 'none'}>
      <Sidebar session={session} rooms={rooms} error={roomsError} activeId={roomId} onRetry={refresh}
        onCreated={(room) => { refresh(); location.hash = roomHash(room); }} onSignOut={onSignOut} />
      {roomId && socket
        ? <RoomView key={roomId} roomId={roomId} session={session} socket={socket} connected={connected}
            unreadElsewhere={unreadElsewhere} invite={invite} onInviteUsed={onInviteUsed} onJoined={refresh} onRead={onRead} />
        : <main className="no-room"><p>{rooms?.length === 0
            ? NO_ROOMS
            : 'Choose a room to pick up the conversation.'}</p></main>}
    </div>
  );
}
