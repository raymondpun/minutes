import type {
  MeetingMeta,
  MeetingSnapshot,
  MeetingSource,
  MonthUsage,
  PauseReason,
  SpeakerConfirmation,
  SpeakerIdentification,
  UploadOffer,
} from '../types';

/**
 * A request the server answered and refused. A request that never got an
 * answer (offline, dropped connection) throws fetch's own TypeError instead.
 * `receivedBytes` comes with a 409 from the upload route: where the server's
 * copy of the file has got to.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly receivedBytes?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    const body = await response
      .json()
      .catch(() => ({}) as { error?: string; receivedBytes?: number });
    throw new ApiError(
      body.error ?? `${response.status} ${response.statusText}`,
      response.status,
      typeof body.receivedBytes === 'number' ? body.receivedBytes : undefined,
    );
  }
  return response.json() as Promise<T>;
}

export interface CreateMeetingInput {
  title: string;
  body: string;
  location: string;
  date: string;
  chair?: string;
  secretary?: string;
  expectedAttendees: string[];
  apologies: string[];
  agenda: string[];
  /** Defaults to 'microphone' on the server. */
  source?: MeetingSource;
}

export const api = {
  health: () =>
    request<{
      ok: boolean;
      project: string;
      location: string;
      models: Record<string, string>;
      singlePassTranscription: boolean;
      retainAudioDays: number | 'forever';
    }>('/api/health'),

  listMeetings: () => request<MeetingMeta[]>('/api/meetings'),

  createMeeting: (input: CreateMeetingInput) =>
    request<MeetingMeta>('/api/meetings', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  getMeeting: (id: string) => request<MeetingSnapshot>(`/api/meetings/${id}`),

  startMeeting: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/start`, { method: 'POST' }),

  rollCallDone: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/roll-call-done`, { method: 'POST' }),

  /**
   * Safe to repeat: an already paused meeting answers with its meta, and so
   * does one that already has a pause with this `pauseId`.
   */
  pauseMeeting: (id: string, reason: PauseReason = 'manual', pauseId?: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/pause`, {
      method: 'POST',
      body: JSON.stringify(pauseId ? { reason, pauseId } : { reason }),
    }),

  /**
   * Safe to repeat: an already recording meeting answers with its meta.
   * `pause` is a pause no pause request got through for: a meeting still
   * recording on the server records it, so the gap is kept. Its `pauseId` is
   * the one its pause requests carried, so the server records it only once.
   */
  resumeMeeting: (id: string, pause?: { reason: PauseReason; pausedAt: string; pauseId: string }) =>
    request<MeetingMeta>(`/api/meetings/${id}/resume`, {
      method: 'POST',
      ...(pause
        ? {
            body: JSON.stringify({
              pause: { reason: pause.reason, pausedAt: pause.pausedAt, pauseId: pause.pauseId },
            }),
          }
        : {}),
    }),

  stopMeeting: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/stop`, { method: 'POST' }),

  confirmSpeakers: (id: string, speakers: SpeakerConfirmation[]) =>
    request<{ speakers: SpeakerIdentification[] }>(`/api/meetings/${id}/speakers`, {
      method: 'PUT',
      body: JSON.stringify({ speakers }),
    }),

  regenerate: (id: string) =>
    request<{ ok: boolean }>(`/api/meetings/${id}/minutes/regenerate`, {
      method: 'POST',
    }),

  retranscribe: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/retranscribe`, { method: 'POST' }),

  /** Carry on a failed meeting from the stage that failed, reusing saved work. */
  retry: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/retry`, { method: 'POST' }),

  /**
   * Send one piece of an uploaded file. `offset` must be where the server's
   * copy has got to; if not, the 409 carries `receivedBytes` (see ApiError).
   */
  uploadChunk: (
    id: string,
    offset: number,
    total: number,
    name: string,
    blob: Blob,
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({
      offset: String(offset),
      total: String(total),
      name,
    });
    return request<{ receivedBytes: number; totalBytes: number }>(
      `/api/meetings/${id}/upload?${query.toString()}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
        signal,
      },
    );
  },

  /**
   * Every byte is in: the server checks the file and answers 202 with the
   * meeting in `converting`. It becomes `uploaded` once the converted audio is
   * ready and priced, or `failed` if it cannot be converted.
   */
  finishUpload: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/upload/finish`, { method: 'POST' }),

  /** What processing costs, for a meeting in `uploaded` (409 before then). */
  uploadOffer: (id: string) => request<UploadOffer>(`/api/meetings/${id}/upload/offer`),

  /** Start converting and processing an uploaded recording. */
  processUpload: (id: string) =>
    request<MeetingMeta>(`/api/meetings/${id}/upload/process`, {
      method: 'POST',
      body: JSON.stringify({ consent: true }),
    }),

  /** This month's estimated AI spend. 503 when the record cannot be read. */
  usage: () => request<MonthUsage>('/api/usage'),

  deleteMeeting: (id: string) =>
    request<{ ok: boolean }>(`/api/meetings/${id}`, { method: 'DELETE' }),

  /**
   * One decimal place, rounded up. The server plays the segment containing
   * `at`, and the previous speaker's segment usually ends exactly where the
   * next begins (12.34), so rounding down (12.3) would play the previous
   * speaker. The epsilon keeps an exact tenth (12.3) from becoming 12.4.
   */
  clipUrl: (id: string, at: number) =>
    `/api/meetings/${id}/clip?at=${encodeURIComponent(Math.ceil(Math.max(0, at) * 10 - 1e-9) / 10)}`,

  docxUrl: (id: string) => `/api/meetings/${id}/minutes.docx`,
  minutesUrl: (id: string) => `/api/meetings/${id}/minutes.md`,
  transcriptUrl: (id: string) => `/api/meetings/${id}/transcript.txt`,
};
