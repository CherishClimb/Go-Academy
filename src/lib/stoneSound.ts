// Pure Web Audio API realistic wooden Go stone sound synthesizer (KGS / Fox Weiqi style)
// Zero audio asset files, zero network requests, instant zero-latency playback, global user mute toggle.

const SOUND_STORAGE_KEY = 'fwg_sound_enabled_v1';

let audioCtx: AudioContext | null = null;
let cachedNoiseBuffer: AudioBuffer | null = null;
let soundEnabledState: boolean | null = null;
const listeners = new Set<(enabled: boolean) => void>();

function readStoredSoundEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(SOUND_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function isSoundEnabled(): boolean {
  if (soundEnabledState === null) {
    soundEnabledState = readStoredSoundEnabled();
  }
  return soundEnabledState;
}

export function setSoundEnabled(enabled: boolean): void {
  soundEnabledState = enabled;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(SOUND_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // ignore storage quota errors
    }
  }
  for (const fn of listeners) fn(enabled);
}

export function toggleSoundEnabled(): boolean {
  const next = !isSoundEnabled();
  setSoundEnabled(next);
  if (next) {
    // Immediate tactile preview of the new KGS/Fox stone snap when unmuting
    playStoneClick();
  }
  return next;
}

export function subscribeSoundEnabled(
  listener: (enabled: boolean) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
    cachedNoiseBuffer = null;
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (cachedNoiseBuffer && cachedNoiseBuffer.sampleRate === ctx.sampleRate) {
    return cachedNoiseBuffer;
  }
  const durationSec = 0.08;
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // Crisp white noise shaped with rapid initial decay for natural percussive transient
  for (let i = 0; i < length; i += 1) {
    const t = i / length;
    data[i] = (Math.random() * 2 - 1) * Math.exp(-t * 5.5);
  }
  cachedNoiseBuffer = buffer;
  return buffer;
}

/**
 * Authentic wooden Go stone click (modeled after slate/clam stones on thick Kaya wood, KGS / Fox Weiqi style).
 * Combines 3 physical layers with subtle per-move micro-variation so consecutive moves feel organic:
 *  1) Crisp high-frequency stone-on-lacquer contact snap (~2.5 kHz, 12 ms)
 *  2) Woody midrange knock resonance (~880 Hz, 26 ms)
 *  3) Warm solid Kaya-board low body thump (~235 Hz -> 145 Hz, 42 ms, low-passed)
 */
export function playStoneClick(): void {
  if (!isSoundEnabled()) return;
  const ctx = getContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const noiseBuf = getNoiseBuffer(ctx);

  // Subtle natural variation (±6% pitch, ±8% loudness) so moves never sound robotic
  const pitchVar = 0.94 + Math.random() * 0.12;
  const volVar = 0.92 + Math.random() * 0.16;

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.72 * volVar, now);
  master.connect(ctx.destination);

  // Layer 1: Crisp hard stone-on-wood contact snap ("啪 / clack")
  const snapSrc = ctx.createBufferSource();
  snapSrc.buffer = noiseBuf;
  const snapBand = ctx.createBiquadFilter();
  snapBand.type = 'bandpass';
  snapBand.frequency.setValueAtTime(2650 * pitchVar, now);
  snapBand.Q.setValueAtTime(1.5, now);
  const snapGain = ctx.createGain();
  snapGain.gain.setValueAtTime(0.001, now);
  snapGain.gain.linearRampToValueAtTime(0.55, now + 0.0012);
  snapGain.gain.exponentialRampToValueAtTime(0.001, now + 0.015);
  snapSrc.connect(snapBand);
  snapBand.connect(snapGain);
  snapGain.connect(master);
  snapSrc.start(now);
  snapSrc.stop(now + 0.02);

  // Layer 2: Dry woody midrange knock ("哒 / tock" — classic KGS/Fox Goban character)
  const woodSrc = ctx.createBufferSource();
  woodSrc.buffer = noiseBuf;
  const woodBand = ctx.createBiquadFilter();
  woodBand.type = 'bandpass';
  woodBand.frequency.setValueAtTime(900 * pitchVar, now);
  woodBand.Q.setValueAtTime(3.0, now);
  const woodGain = ctx.createGain();
  woodGain.gain.setValueAtTime(0.001, now);
  woodGain.gain.linearRampToValueAtTime(0.68, now + 0.0018);
  woodGain.gain.exponentialRampToValueAtTime(0.001, now + 0.032);
  woodSrc.connect(woodBand);
  woodBand.connect(woodGain);
  woodGain.connect(master);
  woodSrc.start(now);
  woodSrc.stop(now + 0.04);

  // Layer 3: Thick wooden board cavity thump (heavily damped low-passed resonance, zero electronic "beep")
  const bodyOsc = ctx.createOscillator();
  bodyOsc.type = 'sine';
  bodyOsc.frequency.setValueAtTime(240 * pitchVar, now);
  bodyOsc.frequency.exponentialRampToValueAtTime(140 * pitchVar, now + 0.024);
  const bodyLp = ctx.createBiquadFilter();
  bodyLp.type = 'lowpass';
  bodyLp.frequency.setValueAtTime(420, now);
  const bodyGain = ctx.createGain();
  bodyGain.gain.setValueAtTime(0.001, now);
  bodyGain.gain.linearRampToValueAtTime(0.26, now + 0.002);
  bodyGain.gain.exponentialRampToValueAtTime(0.001, now + 0.044);
  bodyOsc.connect(bodyLp);
  bodyLp.connect(bodyGain);
  bodyGain.connect(master);
  bodyOsc.start(now);
  bodyOsc.stop(now + 0.05);
}

/** Pleasant two-note chime on solving a puzzle. */
export function playCorrectChime(): void {
  if (!isSoundEnabled()) return;
  const ctx = getContext();
  if (!ctx) return;
  const now = ctx.currentTime;
  const notes = [587.33, 880]; // D5 -> A5

  notes.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const start = now + idx * 0.08;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.11, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.24);
  });
}

/** Gentle low tone on wrong move. */
export function playWrongTone(): void {
  if (!isSoundEnabled()) return;
  const ctx = getContext();
  if (!ctx) return;
  const now = ctx.currentTime;

  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(210, now);
  osc.frequency.linearRampToValueAtTime(160, now + 0.14);

  gain.gain.setValueAtTime(0.1, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.18);
}

/** Short celebratory chord when finishing a warm-up session. */
export function playFanfare(): void {
  if (!isSoundEnabled()) return;
  const ctx = getContext();
  if (!ctx) return;
  const now = ctx.currentTime;
  const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6

  notes.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const start = now + idx * 0.07;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.1, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.37);
  });
}
