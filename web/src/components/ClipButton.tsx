import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatElapsed } from '../lib/time';

interface Props {
  meetingId: string;
  /** Seconds from the start of the recording. */
  at: number;
  /** False when the recording is gone: only the time is shown. */
  playable: boolean;
  /** Who or what is being played, for the accessible name ("Speaker 2"). */
  subject?: string;
}

type ClipState = 'idle' | 'loading' | 'playing' | 'gone';

/**
 * The clip playing anywhere on the page, so starting one stops the other.
 * Two voices at once would defeat the point of listening to tell them apart.
 */
let current: { audio: HTMLAudioElement; stop: () => void } | null = null;

/**
 * A small play/pause control for the few seconds of recording around `at`.
 * Without audio it falls back to the plain timestamp.
 */
export default function ClipButton({ meetingId, at, playable, subject }: Props) {
  const [state, setState] = useState<ClipState>('idle');
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Leaving the screen must not leave a voice playing.
  useEffect(
    () => () => {
      const audio = audioRef.current;
      if (!audio) return;
      audio.pause();
      if (current?.audio === audio) current = null;
    },
    [],
  );

  const stop = () => {
    const audio = audioRef.current;
    audio?.pause();
    if (audio && current?.audio === audio) current = null;
    setState('idle');
  };

  const play = async () => {
    if (state === 'playing' || state === 'loading') {
      stop();
      return;
    }
    current?.stop();
    setState('loading');
    const audio = new Audio(api.clipUrl(meetingId, at));
    audioRef.current = audio;
    current = { audio, stop };
    audio.onended = () => {
      if (current?.audio === audio) current = null;
      setState('idle');
    };
    audio.onerror = () => {
      if (current?.audio === audio) current = null;
      setState('gone');
    };
    try {
      await audio.play();
      // Another clip may have started while this one loaded.
      if (current?.audio === audio) setState('playing');
    } catch {
      // A pause() from another clip rejects play(); that is not a missing file.
      if (current?.audio === audio) {
        current = null;
        setState('gone');
      }
    }
  };

  const time = formatElapsed(at);

  if (!playable || state === 'gone') return <span className="t">{time}</span>;

  const verb = state === 'playing' ? 'Pause' : 'Play';
  return (
    <button
      type="button"
      className="clip-play"
      onClick={play}
      aria-label={
        subject ? `${verb} ${subject} at ${time}` : `${verb} the recording at ${time}`
      }
    >
      {state === 'playing' ? '❚❚' : state === 'loading' ? '…' : '▶'}
      <span className="t">{time}</span>
    </button>
  );
}
