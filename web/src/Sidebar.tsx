import { FormEvent, useRef, useState } from 'react';
import { Badge } from './Badge';
import { Room, Session, createRoom, roomIdFrom } from './api';

export const NO_ROOMS = 'You’re not in any rooms yet. Start one, or join with a link someone sent you.';

interface Props {
  session: Session;
  rooms: Room[] | null;
  error: string;
  activeId: string | null;
  onRetry: () => void;
  onCreated: (room: Room) => void;
  onSignOut: () => void;
}

export function Sidebar({ session, rooms, error, activeId, onRetry, onCreated, onSignOut }: Props) {
  const createDialog = useRef<HTMLDialogElement>(null);
  const joinDialog = useRef<HTMLDialogElement>(null);
  const [createError, setCreateError] = useState('');
  const [busy, setBusy] = useState(false);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setCreateError('');
    try {
      const { room } = await createRoom(session.token, {
        name: String(data.get('name')),
        description: String(data.get('description')) || undefined,
        isPrivate: data.get('private') === 'on',
      });
      form.reset();
      createDialog.current?.close();
      onCreated(room);
    } catch (err) {
      setCreateError((err as Error).message);
    }
    setBusy(false);
  }

  function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = roomIdFrom(String(new FormData(event.currentTarget).get('link')));
    if (!id) return;
    event.currentTarget.reset();
    joinDialog.current?.close();
    location.hash = `#/room/${id}`;
  }

  return (
    <nav className="sidebar" aria-label="Rooms">
      <p className="wordmark">Twang</p>
      {error && <p className="error" role="alert">{error} <button className="link" onClick={onRetry}>Reload rooms</button></p>}
      <ul className="rooms">
        {rooms?.length === 0 && <li className="rooms-empty">{NO_ROOMS}</li>}
        {rooms?.map((room) => (
          <li key={room.id}>
            <a href={`#/room/${room.id}`} aria-current={room.id === activeId ? 'page' : undefined}>
              <span className="room-name">{room.name}</span>
              <Badge count={room.unread ?? 0} />
              <span className="room-meta">{room.isPrivate ? 'Private' : `${room.memberCount} ${room.memberCount === 1 ? 'member' : 'members'}`}</span>
            </a>
          </li>
        ))}
      </ul>
      <div className="sidebar-actions">
        <button className="primary" onClick={() => createDialog.current?.showModal()}>New room</button>
        <button className="secondary" onClick={() => joinDialog.current?.showModal()}>Join with a link</button>
      </div>
      <p className="me"><span>{session.user.username}</span><button className="link" onClick={onSignOut}>Log out</button></p>

      <dialog ref={createDialog} aria-labelledby="create-title">
        <form onSubmit={create}>
          <h2 id="create-title">New room</h2>
          <label>Name<input name="name" required maxLength={60} /></label>
          <label>What’s it for? (optional)<input name="description" maxLength={140} /></label>
          <label className="check"><input type="checkbox" name="private" />
            <span>Private<small>Only you can open it. Inviting people to private rooms isn’t available yet.</small></span>
          </label>
          {createError && <p className="error" role="alert">{createError}</p>}
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => createDialog.current?.close()}>Cancel</button>
            <button className="primary" disabled={busy}>Create room</button>
          </div>
        </form>
      </dialog>

      <dialog ref={joinDialog} aria-labelledby="join-title">
        <form onSubmit={join}>
          <h2 id="join-title">Join with a link</h2>
          <label>Room link<input name="link" required autoComplete="off" /></label>
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => joinDialog.current?.close()}>Cancel</button>
            <button className="primary">Join room</button>
          </div>
        </form>
      </dialog>
    </nav>
  );
}
