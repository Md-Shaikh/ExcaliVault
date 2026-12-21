/** Browser voice note & desktop screen+mic capture via MediaRecorder + Web Audio mixer. */
export type RecKind = 'voice' | 'screen';

function pickMime(candidates: string[]): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const c of candidates) if (MediaRecorder.isTypeSupported(c)) return c;
  return '';
}

export const canRecordVoice = () => typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
export const canRecordScreen = () => typeof MediaRecorder !== 'undefined' && !!(navigator.mediaDevices as any)?.getDisplayMedia;

export interface ActiveRecording {
  kind: RecKind;
  startedAt: number;
  stop: () => void;
  done: Promise<{ blob: Blob; mime: string; durationMs: number }>;
}

export async function startRecording(kind: RecKind, withMic = true): Promise<ActiveRecording> {
  const streams: MediaStream[] = [];
  let audioCtx: AudioContext | null = null;
  let stream: MediaStream;
  let mime: string;

  if (kind === 'voice') {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    streams.push(stream);
    mime = pickMime(['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']);
  } else {
    const display: MediaStream = await (navigator.mediaDevices as any).getDisplayMedia({ video: { frameRate: 30 }, audio: true });
    streams.push(display);
    let mic: MediaStream | null = null;
    if (withMic) {
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        streams.push(mic);
      } catch {
        mic = null;
      }
    }
    const audioSources = [display, mic].filter((s): s is MediaStream => !!s && s.getAudioTracks().length > 0);
    if (audioSources.length > 1) {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      for (const s of audioSources) audioCtx.createMediaStreamSource(s).connect(dest);
      stream = new MediaStream([...display.getVideoTracks(), ...dest.stream.getAudioTracks()]);
    } else {
      stream = new MediaStream([...display.getVideoTracks(), ...(audioSources[0]?.getAudioTracks() || [])]);
    }
    mime = pickMime(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']);
  }

  const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  const chunks: Blob[] = [];
  const startedAt = Date.now();
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const cleanup = () => {
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    audioCtx?.close().catch(() => {});
  };

  const done = new Promise<{ blob: Blob; mime: string; durationMs: number }>((resolve, reject) => {
    rec.onstop = () => {
      cleanup();
      const type = (rec.mimeType || mime || (kind === 'voice' ? 'audio/webm' : 'video/webm')).split(';')[0];
      resolve({ blob: new Blob(chunks, { type }), mime: type, durationMs: Date.now() - startedAt });
    };
    rec.onerror = () => {
      cleanup();
      reject(new Error('Recording failed.'));
    };
  });

  const stop = () => {
    if (rec.state !== 'inactive') rec.stop();
  };
  stream.getVideoTracks().forEach((t) => t.addEventListener('ended', stop));
  rec.start(1000);
  return { kind, startedAt, stop, done };
}
