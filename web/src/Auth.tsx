import { FormEvent, useEffect, useRef, useState } from 'react';
import { Session, login, register } from './api';
import { StringSim, createLoop, fitCanvas, reducedMotion, token } from './string';

export function Auth({ onSession, invited }: { onSession: (s: Session) => void; invited: boolean }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pluck = useRef<(amount: number) => void>(() => {});
  const joining = mode === 'register';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? '').trim();
    const password = String(form.get('password') ?? '');
    setBusy(true);
    setError('');
    try {
      onSession(joining
        ? await register(field('email'), field('username'), password)
        : await login(field('email'), password));
    } catch (err) {
      const message = (err as Error).message;
      setError(message === 'Invalid credentials' ? 'That email and password don’t match. Check both and try again.'
        : message === 'email or username already taken' ? 'That email or username is already taken.' : message);
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <section className="auth-pitch">
        <p className="wordmark">Twang</p>
        <h1>Talk down the line</h1>
        <p className="auth-about">
          Every room is a string. It shakes when someone types, and their bead slides down when they’ve read your message.
        </p>
      </section>
      <AuthString pluckRef={pluck} />
      <form className="auth-form" onSubmit={submit} onInput={() => pluck.current(16)}>
        <h2>{joining ? 'Create your account' : 'Log in'}</h2>
        {invited && <p className="note">You’ve been sent a room link. You’ll go straight there.</p>}
        <label>Email<input name="email" type="email" autoComplete="email" required /></label>
        {joining && (
          <label>Username
            <input name="username" autoComplete="username" required minLength={3} maxLength={20} pattern="[a-zA-Z0-9_]+"
              title="Letters, numbers and underscores" aria-describedby="username-help" />
            <small id="username-help">3 to 20 letters, numbers or underscores</small>
          </label>
        )}
        <label>Password
          <input name="password" type="password" required minLength={joining ? 8 : undefined}
            autoComplete={joining ? 'new-password' : 'current-password'} aria-describedby={joining ? 'password-help' : undefined} />
          {joining && <small id="password-help">At least 8 characters</small>}
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          {joining ? (busy ? 'Creating account…' : 'Create account') : (busy ? 'Logging in…' : 'Log in')}
        </button>
        <button type="button" className="link" onClick={() => { setMode(joining ? 'login' : 'register'); setError(''); pluck.current(30); }}>
          {joining ? 'I already have an account' : 'Create an account'}
        </button>
      </form>
    </main>
  );
}

// Runs from the edge of the screen to the form. Shakes as you type, and can be
// plucked with the pointer.
function AuthString({ pluckRef }: { pluckRef: React.RefObject<(amount: number) => void> }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const sim = new StringSim();
    // Arrives slack, then is pulled tight
    let slack = reducedMotion() ? 0 : 1;
    let colour = token('--string');
    const middle = () => canvas.clientHeight / 2;

    const loop = createLoop((seconds) => {
      const before = slack;
      slack = Math.max(0, slack - seconds * 1.5);
      if (before > 0 && slack === 0) sim.pluck(canvas.clientWidth * 0.45, 40, 0, 110);
      sim.advance(seconds, null);
      const ctx = fitCanvas(canvas);
      const width = canvas.clientWidth;
      const sag = slack * slack * 90;
      ctx.strokeStyle = colour;
      ctx.lineWidth = 5;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let x = 0; x <= width + 4; x += 4) ctx.lineTo(x, middle() + sim.at(x) * 1.6 + sag * Math.sin((Math.PI * x) / width));
      ctx.stroke();
      return slack > 0 || sim.moving;
    });

    pluckRef.current = (amount) => { sim.pluck(canvas.clientWidth - 60, amount * (Math.random() < 0.5 ? -1 : 1), -1); loop.wake(); };
    let previous: number | null = null;
    const onPointer = (e: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      const y = e.clientY - box.top - middle();
      const x = e.clientX - box.left;
      if (previous !== null && previous * y < 0 && x > 0 && x < box.width) { sim.pluck(x, Math.sign(y) * 34, 0, 50); loop.wake(); }
      previous = y;
    };
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => { colour = token('--string'); loop.wake(); };
    const resize = new ResizeObserver(() => { sim.resize(canvas.clientWidth); loop.wake(); });
    resize.observe(canvas);
    window.addEventListener('pointermove', onPointer);
    scheme.addEventListener('change', onScheme);
    return () => {
      resize.disconnect();
      window.removeEventListener('pointermove', onPointer);
      scheme.removeEventListener('change', onScheme);
      loop.stop();
    };
  }, [pluckRef]);

  return <canvas ref={ref} className="auth-string" aria-hidden="true" />;
}
