import type {
  AddToLidarrResult,
  AppVersionInfo,
  BulkImportPlexPlaylistsResult,
  ChainStepEvent,
  ContinueChainRequest,
  GeneratePlaylistRequest,
  ImportPlexPlaylistResult,
  LibraryFilterOptions,
  LibraryStatus,
  LibraryTrack,
  LidarrTestResult,
  LogEntry,
  MissingTrackRecord,
  PlaylistDetail,
  PlaylistSummary,
  PlexAudioPlaylistSummary,
  PlexMusicSection,
  PlexPinPollResult,
  PlexPinStartResult,
  PlexTestResult,
  PublicSettings,
  SwapTrackRequest,
  SwapTrackResult,
  SyncRunRecord,
  UpdatePlaylistScheduleRequest,
  UpdateSettingsPayload,
} from '../../shared/types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    throw new ApiError(
      data.error || `Request failed (HTTP ${response.status})`,
      response.status,
      data.code,
    );
  }
  return data;
}

export async function fetchSettings(): Promise<PublicSettings> {
  const res = await fetch('/api/settings');
  const data = await parseJsonResponse<{ settings: PublicSettings }>(res);
  return data.settings;
}

export async function saveSettings(
  payload: UpdateSettingsPayload,
): Promise<{ settings: PublicSettings; libraryStatus: LibraryStatus }> {
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse<{ settings: PublicSettings; libraryStatus: LibraryStatus }>(res);
}

export async function testPlexConnection(payload: {
  plexUrl?: string;
  plexToken?: string;
}): Promise<PlexTestResult> {
  const res = await fetch('/api/settings/test-plex', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as PlexTestResult;
}

export async function fetchPlexSections(): Promise<PlexMusicSection[]> {
  const res = await fetch('/api/settings/plex-sections');
  const data = await parseJsonResponse<{ sections: PlexMusicSection[] }>(res);
  return data.sections;
}

export async function startPlexAuthPin(): Promise<PlexPinStartResult> {
  const res = await fetch('/api/settings/plex-auth/pin', {
    method: 'POST',
  });
  return parseJsonResponse<PlexPinStartResult>(res);
}

export async function pollPlexAuthPin(pinId: number): Promise<PlexPinPollResult> {
  const res = await fetch(`/api/settings/plex-auth/pin/${pinId}`);
  return parseJsonResponse<PlexPinPollResult>(res);
}

export async function testLidarrConnection(payload: {
  lidarrUrl?: string;
  lidarrApiKey?: string;
}): Promise<LidarrTestResult> {
  const res = await fetch('/api/settings/test-lidarr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as LidarrTestResult;
}

export async function fetchMissingTracks(playlistId: number): Promise<MissingTrackRecord[]> {
  const res = await fetch(`/api/playlists/${playlistId}/missing`);
  const data = await parseJsonResponse<{ missing: MissingTrackRecord[] }>(res);
  return data.missing;
}

export async function addMissingTrackToLidarr(
  playlistId: number,
  payload: { artist: string; title: string; recordingMbid?: string | null },
): Promise<AddToLidarrResult> {
  const res = await fetch(`/api/playlists/${playlistId}/missing/lidarr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as AddToLidarrResult;
}

export async function updatePlaylistSchedule(
  playlistId: number,
  payload: UpdatePlaylistScheduleRequest,
): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${playlistId}/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function runPlaylistScheduleNow(playlistId: number): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${playlistId}/schedule/run`, {
    method: 'POST',
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function fetchLibraryStatus(): Promise<LibraryStatus> {
  const res = await fetch('/api/library/status');
  const data = await parseJsonResponse<{ status: LibraryStatus }>(res);
  return data.status;
}

export async function fetchLibraryFilterOptions(): Promise<LibraryFilterOptions> {
  const res = await fetch('/api/library/filters');
  const data = await parseJsonResponse<{ filters: LibraryFilterOptions }>(res);
  return data.filters;
}

export async function fetchPlaylistContextTags(playlistId: number): Promise<{
  genres: string[];
  styles: string[];
  moods: string[];
}> {
  const res = await fetch(`/api/playlists/${playlistId}/tags`);
  const data = await parseJsonResponse<{
    tags: { genres: string[]; styles: string[]; moods: string[] };
  }>(res);
  return data.tags;
}

export async function fetchAppVersion(): Promise<AppVersionInfo> {
  const res = await fetch('/api/version');
  return parseJsonResponse<AppVersionInfo>(res);
}

export async function fetchLogs(limit = 200): Promise<LogEntry[]> {
  const res = await fetch(`/api/logs?limit=${limit}`);
  const data = await parseJsonResponse<{ logs: LogEntry[] }>(res);
  return data.logs;
}

export async function clearLogs(): Promise<void> {
  const res = await fetch('/api/logs', { method: 'DELETE' });
  await parseJsonResponse<{ cleared: boolean }>(res);
}

export async function syncLibraryNow(): Promise<{ run: SyncRunRecord; status: LibraryStatus }> {
  const res = await fetch('/api/library/sync', { method: 'POST' });
  return parseJsonResponse<{ run: SyncRunRecord; status: LibraryStatus }>(res);
}

export async function searchLibraryTracks(
  query: string,
  limit = 30,
  offset = 0,
): Promise<{ tracks: LibraryTrack[]; total: number; limit: number; offset: number }> {
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
    offset: String(offset),
  });
  const res = await fetch(`/api/library/tracks?${params.toString()}`);
  return parseJsonResponse<{ tracks: LibraryTrack[]; total: number; limit: number; offset: number }>(
    res,
  );
}

export async function fetchPlaylists(): Promise<PlaylistSummary[]> {
  const res = await fetch('/api/playlists');
  const data = await parseJsonResponse<{ playlists: PlaylistSummary[] }>(res);
  return data.playlists;
}

export async function fetchPlaylistDetail(id: number): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${id}`);
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function renamePlaylistApi(id: number, name: string): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function deletePlaylistApi(
  id: number,
  deleteFromPlex = false,
): Promise<{ deleted: boolean; deletedFromPlex: boolean }> {
  const qs = deleteFromPlex ? '?deleteFromPlex=1' : '';
  const res = await fetch(`/api/playlists/${id}${qs}`, { method: 'DELETE' });
  return parseJsonResponse<{ deleted: boolean; deletedFromPlex: boolean }>(res);
}

export async function addTrackToPlaylistApi(
  playlistId: number,
  ratingKey: string,
): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${playlistId}/tracks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ratingKey }),
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function removeTrackFromPlaylistApi(
  playlistId: number,
  trackId: number,
): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${playlistId}/tracks/${trackId}`, {
    method: 'DELETE',
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function swapPlaylistTrackApi(
  playlistId: number,
  trackId: number,
  controls?: SwapTrackRequest,
): Promise<SwapTrackResult> {
  const res = await fetch(`/api/playlists/${playlistId}/tracks/${trackId}/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(controls ?? {}),
  });
  return parseJsonResponse<SwapTrackResult>(res);
}

export async function reorderPlaylistTracksApi(
  playlistId: number,
  orderedTrackIds: number[],
): Promise<PlaylistDetail> {
  const res = await fetch(`/api/playlists/${playlistId}/reorder`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderedTrackIds }),
  });
  const data = await parseJsonResponse<{ playlist: PlaylistDetail }>(res);
  return data.playlist;
}

export async function syncPlaylistToPlexApi(playlistId: number): Promise<{
  playlist: PlaylistDetail;
  plexPlaylistId: string;
  createdNew: boolean;
  chunksSent: number;
  tracksSynced: number;
}> {
  const res = await fetch(`/api/playlists/${playlistId}/sync`, { method: 'POST' });
  return parseJsonResponse(res);
}

export async function fetchPlexPlaylists(): Promise<PlexAudioPlaylistSummary[]> {
  const res = await fetch('/api/playlists/plex');
  const data = await parseJsonResponse<{ playlists: PlexAudioPlaylistSummary[] }>(res);
  return data.playlists;
}

export async function importPlexPlaylistApi(
  plexPlaylistId: string,
): Promise<ImportPlexPlaylistResult> {
  const res = await fetch('/api/playlists/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plexPlaylistId }),
  });
  return parseJsonResponse<ImportPlexPlaylistResult>(res);
}

export async function importPlexPlaylistsBatchApi(
  plexPlaylistIds: string[],
): Promise<BulkImportPlexPlaylistsResult> {
  const res = await fetch('/api/playlists/import-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plexPlaylistIds }),
  });
  return parseJsonResponse<BulkImportPlexPlaylistsResult>(res);
}

export async function pullPlexPlaylistApi(
  playlistId: number,
  overwrite = false,
): Promise<ImportPlexPlaylistResult> {
  const res = await fetch(`/api/playlists/${playlistId}/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ overwrite }),
  });
  return parseJsonResponse<ImportPlexPlaylistResult>(res);
}

export interface GenerateStreamResult {
  playlist: PlaylistDetail;
  stopReason: string;
  hopsPerformed: number;
  totalCandidatesChecked: number;
  totalSkippedMissing: number;
  totalSkippedDuplicate: number;
  totalSkippedFiltered?: number;
}

async function readChainSseStream(
  url: string,
  payload: unknown,
  onProgress: (event: ChainStepEvent) => void,
  signal?: AbortSignal,
): Promise<GenerateStreamResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Playlist chaining failed (HTTP ${res.status})`);
  }

  if (!res.body) {
    throw new Error('Streaming response body is unavailable.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: GenerateStreamResult | null = null;
  let streamError: string | null = null;

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join('\n');
    const parsed = JSON.parse(rawJson);
    if (eventName === 'progress') {
      onProgress(parsed as ChainStepEvent);
    } else if (eventName === 'done') {
      finalResult = parsed as GenerateStreamResult;
    } else if (eventName === 'error') {
      streamError = parsed.error || 'Playlist chaining failed.';
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let boundaryIdx = buffer.indexOf('\n\n');
    while (boundaryIdx !== -1) {
      const block = buffer.slice(0, boundaryIdx).trim();
      buffer = buffer.slice(boundaryIdx + 2);
      if (block) {
        processBlock(block);
      }
      boundaryIdx = buffer.indexOf('\n\n');
    }
  }

  if (buffer.trim()) {
    processBlock(buffer.trim());
  }

  if (streamError) {
    throw new Error(streamError);
  }
  if (!finalResult) {
    throw new Error('Playlist chaining stream closed before completing.');
  }
  return finalResult;
}

/**
 * Generates a playlist via SSE streaming so the UI displays real-time sequential
 * ListenBrainz chaining progress and supports cancellation while preserving local drafts.
 */
export async function generatePlaylistStream(
  payload: GeneratePlaylistRequest,
  onProgress: (event: ChainStepEvent) => void,
  signal?: AbortSignal,
): Promise<GenerateStreamResult> {
  return readChainSseStream('/api/playlists/generate?stream=1', payload, onProgress, signal);
}

/**
 * Continues ListenBrainz chaining on an existing playlist via SSE streaming.
 */
export async function continuePlaylistStream(
  playlistId: number,
  payload: ContinueChainRequest,
  onProgress: (event: ChainStepEvent) => void,
  signal?: AbortSignal,
): Promise<GenerateStreamResult> {
  return readChainSseStream(
    `/api/playlists/${playlistId}/continue?stream=1`,
    payload,
    onProgress,
    signal,
  );
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
