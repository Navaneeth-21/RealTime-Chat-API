import { useRef, useState } from 'react';
import { copyText, inviteCode, roomLink } from './api';

export function Invite({ token, roomId }: { token: string; roomId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [link, setLink] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load(reset: boolean) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const { code } = await inviteCode(token, roomId, reset);
      setLink(roomLink({ id: roomId, invite: code }));
      if (reset) setStatus('Link reset. The old one no longer works.');
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <>
      <button className="secondary" onClick={() => { dialog.current?.showModal(); load(false); }}>Invite</button>
      <dialog ref={dialog} aria-labelledby="invite-title">
        <div className="dialog-body">
          <h2 id="invite-title">Invite people</h2>
          <label>Invite link
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-describedby="invite-help" />
            <small id="invite-help">Anyone with this link can join. If it reaches the wrong person, reset it. People already in the room stay.</small>
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <p role="status" className="invite-status">{status}</p>
          <div className="dialog-actions">
            <button className="link" disabled={busy} onClick={() => load(true)}>Reset link</button>
            <button className="secondary" onClick={() => dialog.current?.close()}>Close</button>
            <button className="primary" disabled={busy || !link}
              onClick={async () => { if (await copyText(link)) setStatus('Link copied.'); }}>Copy link</button>
          </div>
        </div>
      </dialog>
    </>
  );
}
