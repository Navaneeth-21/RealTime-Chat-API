import { KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Socket } from 'socket.io-client';
import { Session, colourOf, copyText, roomLink } from './api';
import { Badge } from './Badge';
import { Invite } from './Invite';
import { ThreadMessage, useRoom } from './useRoom';
import { ThreadString } from './string';

const MAX_LENGTH = 2000; // enforced by the server
const GROUP_MS = 5 * 60 * 1000;

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const dayOf = (iso: string) => {
  const date = new Date(iso);
  return date.toDateString() === new Date().toDateString() ? 'Today' : day.format(date);
};

interface Props {
  roomId: string;
  session: Session;
  socket: Socket;
  connected: boolean;
  unreadElsewhere: number;
  invite?: string;
  onInviteUsed: (roomId: string) => void;
  onJoined: () => void;
  onRead: (roomId: string) => void;
}

export function RoomView({ roomId, session, socket, connected, unreadElsewhere, invite, onInviteUsed, onJoined, onRead }: Props) {
  const thread = useRoom({ roomId, invite, session, socket, onJoined, onInviteUsed });
  const { room, joinError, messages, online, reads, typing, people } = thread;
  const me = session.user;

  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const string = useRef<ThreadString | null>(null);
  const atBottom = useRef(true);
  const seen = useRef<{ first?: string; last?: string; height: number }>({ height: 0 });
  const [unseen, setUnseen] = useState(false);
  const [copied, setCopied] = useState(false);


  const joined = !joinError;
  useEffect(() => {
    if (!joined) return;
    string.current = new ThreadString(canvas.current!, scroller.current!);
    return () => { string.current?.destroy(); string.current = null; };
  }, [joined]);

  // Stay at the newest message when the layout changes, e.g. when fonts load or
  // an on-screen keyboard opens
  useEffect(() => {
    const el = scroller.current;
    if (!joined || !el) return;
    const observer = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, [joined]);

  // Keep the scroll position sensible when messages are added at either end
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return; // the join failed, so the thread isn't shown
    const first = messages[0]?.key;
    const last = messages.at(-1);
    const { first: oldFirst, last: oldLast, height } = seen.current;
    if (last?.key !== oldLast) {
      const mine = last?.live && last.sender.id === me.id;
      if (last?.live) { if (mine) string.current?.sent(); else string.current?.received(); }
      if (atBottom.current || mine || !oldLast) el.scrollTop = el.scrollHeight;
      else if (last?.live) setUnseen(true);
    } else if (first !== oldFirst) {
      el.scrollTop += el.scrollHeight - height;
    }
    seen.current = { first, last: last?.key, height: el.scrollHeight };
    string.current?.layout();
  }, [messages, me.id]);

  const typists = useMemo(() => [...typing.values()], [typing]);
  useEffect(() => { string.current?.setTyping(typists.length > 0); }, [typists]);
  useEffect(() => { string.current?.setConnected(connected); }, [connected]);
  useEffect(() => {
    string.current?.setBeads([...reads].filter(([id]) => id !== me.id && people.has(id)).map(([id, messageId]) =>
      ({ id, messageId, name: people.get(id)!.username, colour: colourOf(id) })));
  }, [reads, people, me.id]);

  // Tell others how far you've read, once the newest message is actually on screen
  const lastSent = messages.findLast((m) => m.status === 'sent')?.id;
  const reported = useRef<string | undefined>(undefined);
  const report = useRef(() => {});
  report.current = () => {
    if (!room || !lastSent || !atBottom.current || document.hidden || !socket.connected || reported.current === lastSent) return;
    reported.current = lastSent;
    socket.emit('mark_as_read', { roomId, messageId: lastSent });
    onRead(roomId);
  };
  useEffect(() => {
    const id = setTimeout(() => report.current(), 300);
    return () => clearTimeout(id);
  }, [lastSent, room]);
  useEffect(() => {
    const onVisible = () => report.current();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  function onScroll() {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (atBottom.current) { setUnseen(false); report.current(); }
  }

  async function copyLink() {
    if (!(await copyText(roomLink({ id: roomId })))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const readers = useMemo(() => {
    const byMessage = new Map<string, string[]>();
    for (const [id, messageId] of reads) {
      const person = people.get(id);
      if (person && id !== me.id) byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), person.username]);
    }
    return byMessage;
  }, [reads, people, me.id]);

  if (joinError) {
    return (
      <main className="no-room">
        <p role="alert">{joinError}</p>
        <p className="no-room-actions">
          <button className="primary" onClick={thread.join}>Try again</button>
          <a href="#/">Back to rooms</a>
        </p>
      </main>
    );
  }

  const others = online.filter((u) => u.id !== me.id);
  const status = !connected ? 'Connection lost. Reconnecting…'
    : typists.length === 1 ? `${typists[0]} is typing`
    : typists.length === 2 ? `${typists[0]} and ${typists[1]} are typing`
    : typists.length > 2 ? `${typists.length} people are typing` : '';

  return (
    <main className="room">
      <header className="room-header">
        <a className="back" href="#/">
          <span className="sr">Back to rooms</span>
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <Badge count={unreadElsewhere} />
        </a>
        <div className="room-title">
          <h1>{room?.name ?? '\u00a0'}</h1>
          {room?.description && <p>{room.description}</p>}
        </div>
        <ul className="here" aria-label="Here now">
          {others.slice(0, 5).map((u) => (
            <li key={u.id} style={{ background: colourOf(u.id) }} title={`${u.username} is here`}>
              <span aria-hidden="true">{u.username[0].toUpperCase()}</span><span className="sr">{u.username}</span>
            </li>
          ))}
          {others.length > 5 && <li className="more">+{others.length - 5}</li>}
        </ul>
        {room && !room.isPrivate && <button className="secondary" onClick={copyLink}>{copied ? 'Link copied' : 'Copy link'}</button>}
        {thread.canInvite && <Invite token={session.token} roomId={roomId} />}
      </header>

      <div className="thread">
        <canvas ref={canvas} aria-hidden="true" />
        <div className="scroller" ref={scroller} onScroll={onScroll} tabIndex={0} role="log" aria-label="Messages">
          <div className="messages">
            <i className="spine" aria-hidden="true" />
            {thread.hasMore && (
              <button className="secondary older" onClick={thread.loadOlder} disabled={thread.loadingOlder}>
                {thread.loadingOlder ? 'Loading…' : 'Load older messages'}
              </button>
            )}
            {messages.map((message, i) => (
              <Row key={message.key} message={message} previous={messages[i - 1]} mine={message.sender.id === me.id}
                readers={readers.get(message.id)} onRetry={thread.retry} onDiscard={thread.discard} />
            ))}
            {room && messages.length === 0 && (
              <p className="empty">{!room.isPrivate ? 'Nobody has said anything yet. Send the first message, or copy the link to bring people in.'
                : thread.canInvite ? 'Nobody has said anything yet. Send the first message, or invite people in.'
                : 'Nobody has said anything yet. Send the first message.'}</p>
            )}
          </div>
        </div>
        {unseen && <button className="primary jump" onClick={() => {
          scroller.current!.scrollTo({ top: scroller.current!.scrollHeight, behavior: 'smooth' });
        }}>New messages</button>}
      </div>

      <Composer socket={socket} roomId={roomId} ready={room !== null} status={status} onSend={thread.send} />
    </main>
  );
}

interface RowProps {
  message: ThreadMessage;
  previous?: ThreadMessage;
  mine: boolean;
  readers?: string[];
  onRetry: (m: ThreadMessage) => void;
  onDiscard: (m: ThreadMessage) => void;
}

function Row({ message, previous, mine, readers, onRetry, onDiscard }: RowProps) {
  const newDay = !previous || dayOf(previous.createdAt) !== dayOf(message.createdAt);
  const grouped = !newDay && previous.sender.id === message.sender.id
    && Date.parse(message.createdAt) - Date.parse(previous.createdAt) < GROUP_MS;

  return (
    <>
      {newDay && <p className="day"><span>{dayOf(message.createdAt)}</span></p>}
      <article className="message" data-message={message.id} data-mine={mine || undefined}
        data-live={message.live || undefined} data-status={message.status} data-grouped={grouped || undefined}>
        {!grouped && (
          <p className="byline">
            <b>{mine ? 'You' : message.sender.username}</b> <time dateTime={message.createdAt}>{time.format(new Date(message.createdAt))}</time>
          </p>
        )}
        <div className="bubble"><Text content={message.content} /></div>
        {readers && <span className="sr">Read by {readers.join(', ')}</span>}
        {message.status === 'failed' && (
          <p className="problem" role="alert">{message.problem}{' '}
            <button className="link" onClick={() => onRetry(message)}>Send again</button>{' '}
            <button className="link" onClick={() => onDiscard(message)}>Delete</button>
          </p>
        )}
      </article>
    </>
  );
}

function Text({ content }: { content: string }) {
  return content.split(/(https?:\/\/[^\s<>"]+)/).map((part, i) =>
    i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part);
}

interface ComposerProps { socket: Socket; roomId: string; ready: boolean; status: string; onSend: (content: string) => void }

function Composer({ socket, roomId, ready, status, onSend }: ComposerProps) {
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const lastSignal = useRef(0);
  const idle = useRef(0);

  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  useEffect(() => () => clearTimeout(idle.current), []);

  function signal(isTyping: boolean) {
    clearTimeout(idle.current);
    if (isTyping) idle.current = window.setTimeout(() => signal(false), 2500);
    // Repeated while typing continues, because others forget it after 5 seconds
    const due = Date.now() - lastSignal.current > 3000;
    if (isTyping ? !due : !lastSignal.current) return;
    lastSignal.current = isTyping ? Date.now() : 0;
    if (socket.connected) socket.emit('typing', { roomId, isTyping });
  }

  function submit() {
    const content = text.trim();
    if (!content || !ready) return;
    signal(false);
    onSend(content);
    setText('');
    input.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }

  const left = MAX_LENGTH - text.length;
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <p className="status" role="status">{status}</p>
      <div className="composer-box">
        <textarea ref={input} rows={1} value={text} maxLength={MAX_LENGTH} placeholder="Write a message" aria-label="Message"
          onChange={(e) => { setText(e.target.value); signal(e.target.value.trim() !== ''); }} onKeyDown={onKeyDown} />
        {left <= 200 && <span className="left">{left} left</span>}
        <button className="primary" disabled={!text.trim() || !ready}>Send</button>
      </div>
    </form>
  );
}
