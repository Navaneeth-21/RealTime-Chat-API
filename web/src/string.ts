// The string: a small simulation of a stretched string (the 1D wave equation).
// Waves travel, reflect at the ends and die out on their own.

const SPACING = 8;      // px between points
const SPEED = 1400;     // px per second
const STEP = 1 / 240;   // seconds; SPEED * STEP must stay below SPACING
const DAMPING = 2.4;    // per second
const LIMIT = 26;       // px, so that the string never swings into the text

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export class StringSim {
  private u = new Float32Array(2);
  private v = new Float32Array(2);
  private clock = 0;
  private left = 0;

  resize(length: number): void {
    const n = Math.max(3, Math.ceil(length / SPACING) + 1);
    if (n === this.u.length) return;
    this.u = new Float32Array(n);
    this.v = new Float32Array(n);
  }

  // Bends the string around `at`. With a direction, the bend travels that way.
  pluck(at: number, amount: number, direction: -1 | 0 | 1 = 0, width = 34): void {
    if (reducedMotion()) return;
    for (let i = 1; i < this.u.length - 1; i++) {
      const d = i * SPACING - at;
      const bump = amount * Math.exp((-d * d) / (2 * width * width));
      this.u[i] += bump;
      this.v[i] += (direction * SPEED * bump * d) / (width * width);
    }
  }

  // shakeAt: where someone is holding and shaking the string, if anyone is
  advance(seconds: number, shakeAt: number | null): void {
    const { u, v } = this;
    const k = (SPEED / SPACING) ** 2;
    const damp = Math.exp(-DAMPING * STEP);
    this.left = Math.min(this.left + seconds, 0.05);
    for (; this.left >= STEP; this.left -= STEP) {
      this.clock += STEP;
      if (shakeAt !== null) {
        const force = Math.sin(this.clock * 2 * Math.PI * 5.5) * 32;
        const centre = shakeAt / SPACING;
        for (let i = 1; i < u.length - 1; i++) v[i] += force * Math.exp(-((i - centre) ** 2) / 18);
      }
      for (let i = 1; i < u.length - 1; i++) v[i] = (v[i] + k * (u[i - 1] - 2 * u[i] + u[i + 1]) * STEP) * damp;
      for (let i = 1; i < u.length - 1; i++) u[i] += v[i] * STEP;
    }
  }

  at(position: number): number {
    const p = Math.min(Math.max(position / SPACING, 0), this.u.length - 1.001);
    const i = Math.floor(p);
    const value = this.u[i] + (this.u[i + 1] - this.u[i]) * (p - i);
    return LIMIT * Math.tanh(value / LIMIT);
  }

  get moving(): boolean {
    for (let i = 0; i < this.u.length; i++) if (Math.abs(this.u[i]) > 0.15 || Math.abs(this.v[i]) > 4) return true;
    this.u.fill(0);
    this.v.fill(0);
    return false;
  }
}

// Runs a draw function every frame while there is something to animate.
export function createLoop(frame: (seconds: number) => boolean) {
  let id = 0;
  let last = 0;
  const tick = (now: number) => {
    const again = frame(Math.min((now - last) / 1000, 0.05));
    last = now;
    id = again ? requestAnimationFrame(tick) : 0;
  };
  return {
    wake() { if (!id) { last = performance.now(); id = requestAnimationFrame(tick); } },
    stop() { cancelAnimationFrame(id); id = 0; },
  };
}

export function fitCanvas(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.round(canvas.clientWidth * ratio);
  const height = Math.round(canvas.clientHeight * ratio);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  return ctx;
}

export const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// The conversation's string ---------------------------------------------------

export interface Bead { id: string; name: string; colour: string; messageId: string }

export class ThreadString {
  private sim = new StringSim();
  private loop = createLoop((s) => this.frame(s));
  private ties: { id: string; y: number; edge: number }[] = [];
  private beads: (Bead & { y: number | null })[] = [];
  private spine = 0;
  private slack = 0;
  private typing = false;
  private connected = true;
  private colours = { string: '', ink: '#18205a' };
  private pointerX: number | null = null;
  private cleanup: () => void;

  constructor(private canvas: HTMLCanvasElement, private scroller: HTMLElement) {
    const onScroll = () => this.loop.wake();
    const onPointer = (e: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      const x = e.clientX - box.left - this.spine;
      if (this.pointerX !== null && this.pointerX * x < 0) {
        this.sim.pluck(e.clientY - box.top, Math.sign(x) * 14);
        this.loop.wake();
      }
      this.pointerX = x;
    };
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => { this.colours.string = token('--string'); this.loop.wake(); };
    const resize = new ResizeObserver(() => this.layout());
    resize.observe(scroller);
    if (scroller.firstElementChild) resize.observe(scroller.firstElementChild);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('pointermove', onPointer);
    scheme.addEventListener('change', onScheme);
    onScheme();
    this.cleanup = () => {
      resize.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('pointermove', onPointer);
      scheme.removeEventListener('change', onScheme);
      this.loop.stop();
    };
  }

  destroy(): void { this.cleanup(); }

  // Reads message positions from the page. Uses offsets, which ignore the
  // transforms of messages that are still animating in.
  layout(): void {
    this.sim.resize(this.canvas.clientHeight);
    // On wide screens the messages are centred, so they don't start at the canvas edge
    const content = this.scroller.querySelector<HTMLElement>('.messages');
    const inset = content?.offsetLeft ?? 0;
    this.spine = inset + (content?.querySelector<HTMLElement>('.spine')?.offsetLeft ?? 0);
    this.ties = [...this.scroller.querySelectorAll<HTMLElement>('[data-message]')].map((row) => {
      const bubble = row.querySelector<HTMLElement>('.bubble')!;
      const x = inset + row.offsetLeft + bubble.offsetLeft;
      return {
        id: row.dataset.message!,
        y: row.offsetTop + bubble.offsetTop + 22,
        edge: x > this.spine ? x : x + bubble.offsetWidth,
      };
    });
    this.loop.wake();
  }

  setBeads(beads: Bead[]): void {
    const before = new Map(this.beads.map((b) => [b.id, b.y]));
    this.beads = beads.map((b) => ({ ...b, y: before.get(b.id) ?? null }));
    this.loop.wake();
  }
  setTyping(typing: boolean): void { this.typing = typing; this.loop.wake(); }
  setConnected(connected: boolean): void {
    if (connected && !this.connected) this.sim.pluck(this.canvas.clientHeight / 2, 18, 0, 90);
    this.connected = connected;
    this.loop.wake();
  }
  sent(): void { this.sim.pluck(this.canvas.clientHeight - 50, 24, -1); this.loop.wake(); }
  received(): void { this.sim.pluck(50, -24, 1); this.loop.wake(); }

  private x(y: number): number {
    const sag = this.slack * (15 * Math.sin(y / 70) + 7 * Math.sin(y / 31));
    return this.spine + this.sim.at(y) + sag;
  }

  private frame(seconds: number): boolean {
    const still = reducedMotion();
    const height = this.canvas.clientHeight;
    const ease = still ? 1 : 1 - Math.exp(-9 * seconds);
    this.sim.advance(seconds, this.typing && this.connected && !still ? height - 90 : null);
    this.slack += ((this.connected ? 0 : 1) - this.slack) * ease;

    const ctx = fitCanvas(this.canvas);
    const top = this.scroller.scrollTop;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = this.colours.string;
    ctx.fillStyle = this.colours.string;

    ctx.lineWidth = 3;
    ctx.beginPath();
    for (let y = 0; y <= height + 4; y += 4) ctx.lineTo(this.x(y), y);
    ctx.stroke();

    ctx.lineWidth = 2;
    for (const tie of this.ties) {
      const y = tie.y - top;
      if (y < -20 || y > height + 20) continue;
      const x = this.x(y);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(tie.edge, y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fill();
    }

    // Beads that share a message are stacked along the string
    let settling = false;
    const stacked = new Map<string, number>();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 12px "Atkinson Hyperlegible Next Variable", sans-serif';
    for (const bead of this.beads) {
      const tie = this.ties.find((t) => t.id === bead.messageId);
      if (!tie) continue;
      const place = stacked.get(bead.messageId) ?? 0;
      stacked.set(bead.messageId, place + 1);
      const target = tie.y + 21 + place * 18;
      bead.y ??= target;
      bead.y += (target - bead.y) * ease;
      if (Math.abs(target - bead.y) > 0.3) settling = true; else bead.y = target;

      const y = bead.y - top;
      if (y < -20 || y > height + 20) continue;
      const x = this.x(y);
      ctx.beginPath();
      ctx.arc(x, y, 11, 0, Math.PI * 2);
      ctx.fillStyle = bead.colour;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = this.colours.ink;
      ctx.stroke();
      ctx.fillStyle = this.colours.ink;
      ctx.fillText(bead.name[0].toUpperCase(), x, y + 0.5);
    }

    const target = this.connected ? 0 : 1;
    return settling || Math.abs(target - this.slack) > 0.005 || (this.typing && this.connected && !still) || this.sim.moving;
  }
}
