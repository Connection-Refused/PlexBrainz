export interface PlexMusicSection {
  key: string;
  title: string;
  type: string;
  uuid?: string;
}

export interface LibraryTrack {
  ratingKey: string;
  sectionId: string;
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  durationMs: number;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  thumb: string | null;
  mbid: string | null;
  artistMbid: string | null;
  genres: string[];
  styles: string[];
  moods: string[];
  syncedAt: string;
}

export type PlaylistStatus = 'building' | 'draft' | 'synced' | 'modified';

export type ChainStopReason = 'limit_reached' | 'dead_end' | 'cancelled' | 'error';

export type SeedChainMode = 'single' | 'blend' | 'bridge';

export type PlaylistScheduleMode = 'regenerate' | 'rotate';

export type PlaylistScheduleStatus = 'success' | 'error';

export interface PlaylistTrack {
  id: number;
  playlistId: number;
  position: number;
  ratingKey: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  thumb: string | null;
  matchScore: number | null;
  sourceSeedRatingKey: string | null;
  candidateRank: number | null;
}

export interface PlaylistSummary {
  id: number;
  name: string;
  seedRatingKey: string | null;
  seedRatingKeys?: string[];
  seedMode?: SeedChainMode | null;
  targetLimit: number;
  status: PlaylistStatus;
  stopReason: ChainStopReason | null;
  plexPlaylistId: string | null;
  plexSyncedAt: string | null;
  trackCount: number;
  totalDurationMs: number;
  scheduleIntervalMinutes: number;
  scheduleMode: PlaylistScheduleMode;
  scheduleRotateCount: number;
  scheduleAutoSync: boolean;
  scheduleLastRunAt: string | null;
  scheduleLastStatus: PlaylistScheduleStatus | null;
  scheduleLastError: string | null;
  scheduleNextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdatePlaylistScheduleRequest {
  scheduleIntervalMinutes: number;
  scheduleMode?: PlaylistScheduleMode;
  scheduleRotateCount?: number;
  scheduleAutoSync?: boolean;
}

export interface PlaylistDetail extends PlaylistSummary {
  tracks: PlaylistTrack[];
}

export interface ChainFilters {
  genres?: string[];
  styles?: string[];
  moods?: string[];
  yearMin?: number | null;
  yearMax?: number | null;
}

export interface ChainControlOptions {
  /** Number of hops before an artist can repeat (0 disables cooldown) */
  artistCooldown?: number;
  /** Variety tuning from 0 (strict top match) to 1 (adventurous deep cuts) */
  discoveryBias?: number;
  /** Number of similar candidates requested from ListenBrainz per hop (20-200) */
  similarLimit?: number;
  /** Number of prior tracks to step back through on a dead end (0 disables backtracking) */
  backtrackDepth?: number;
  /** Optional metadata filters applied to candidate tracks */
  filters?: ChainFilters;
}

export interface LibraryFilterOptions {
  genres: string[];
  styles: string[];
  moods: string[];
  yearMin: number | null;
  yearMax: number | null;
}

export interface AppSettings {
  plexUrl: string;
  plexToken: string;
  plexMachineId: string;
  plexSectionIds: string[];
  syncIntervalMinutes: number;
  defaultArtistCooldown: number;
  defaultDiscoveryBias: number;
  defaultSimilarLimit: number;
  lidarrUrl: string;
  lidarrApiKey: string;
  lidarrQualityProfileId: number | null;
  lidarrMetadataProfileId: number | null;
  lidarrRootFolderPath: string;
}

export interface PublicSettings {
  plexUrl: string;
  hasPlexToken: boolean;
  plexMachineId: string;
  plexSectionIds: string[];
  syncIntervalMinutes: number;
  defaultArtistCooldown: number;
  defaultDiscoveryBias: number;
  defaultSimilarLimit: number;
  lidarrUrl: string;
  hasLidarrApiKey: boolean;
  lidarrQualityProfileId: number | null;
  lidarrMetadataProfileId: number | null;
  lidarrRootFolderPath: string;
}

export interface UpdateSettingsPayload {
  plexUrl?: string;
  plexToken?: string;
  plexMachineId?: string;
  clearPlexToken?: boolean;
  plexSectionIds?: string[];
  syncIntervalMinutes?: number;
  defaultArtistCooldown?: number;
  defaultDiscoveryBias?: number;
  defaultSimilarLimit?: number;
  lidarrUrl?: string;
  lidarrApiKey?: string;
  clearLidarrApiKey?: boolean;
  lidarrQualityProfileId?: number | null;
  lidarrMetadataProfileId?: number | null;
  lidarrRootFolderPath?: string;
}

export interface PlexPinStartResult {
  pinId: number;
  code: string;
  authUrl: string;
  clientIdentifier: string;
  expiresAt: string | null;
}

export interface PlexServerConnection {
  uri: string;
  local: boolean;
  relay: boolean;
  protocol: string;
  address: string;
  port: number;
}

export interface PlexServerResource {
  name: string;
  machineIdentifier: string;
  owned: boolean;
  productVersion: string;
  connections: PlexServerConnection[];
  preferredUri: string;
}

export interface PlexPinPollResult {
  authorized: boolean;
  authToken?: string;
  expiresAt?: string | null;
  servers?: PlexServerResource[];
  error?: string;
}

export interface SyncRunRecord {
  id: number;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'success' | 'error';
  tracksSynced: number;
  tracksRemoved: number;
  sectionsSynced: string[];
  errorMessage: string | null;
}

export interface LibraryStatus {
  totalTracks: number;
  totalArtists: number;
  totalAlbums: number;
  syncing: boolean;
  syncIntervalMinutes: number;
  nextScheduledSyncAt: string | null;
  lastRun: SyncRunRecord | null;
}

export interface ChainStepEvent {
  type: 'started' | 'hop' | 'dead_end' | 'completed' | 'cancelled' | 'error';
  playlistId: number;
  currentCount: number;
  targetLimit: number;
  seedTrack?: {
    ratingKey: string;
    title: string;
    artist: string;
  };
  addedTrack?: PlaylistTrack;
  candidatesChecked?: number;
  skippedMissing?: number;
  skippedDuplicate?: number;
  skippedFiltered?: number;
  stopReason?: ChainStopReason;
  message: string;
}

export interface GeneratePlaylistRequest extends ChainControlOptions {
  seedRatingKey?: string;
  seedRatingKeys?: string[];
  seedMode?: 'blend' | 'bridge';
  limit: number;
  name?: string;
}

export interface ContinueChainRequest extends ChainControlOptions {
  additionalTracks?: number;
  targetLimit?: number;
  seedRatingKey?: string;
  fallbackToEarlierTracks?: boolean;
}

export type SwapTrackRequest = ChainControlOptions;

export interface SwapTrackResult {
  playlist: PlaylistDetail;
  previousTrack: PlaylistTrack;
  swappedTrack: PlaylistTrack;
}

export interface PlexTestResult {
  ok: boolean;
  friendlyName?: string;
  machineIdentifier?: string;
  version?: string;
  sections?: PlexMusicSection[];
  error?: string;
}

export interface AppVersionInfo {
  currentVersion: string;
  branch: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  checkedAt: string;
  error?: string;
}

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  timestamp: string;
  level: LogLevel;
  source: string;
  message: string;
  detail?: string;
}

export interface PlexAudioPlaylistSummary {
  plexPlaylistId: string;
  title: string;
  trackCount: number;
  durationMs: number;
  smart: boolean;
  composite: string | null;
  updatedAt: string | null;
  localPlaylistId: number | null;
  localStatus: PlaylistStatus | null;
}

export interface ImportPlexPlaylistResult {
  playlist: PlaylistDetail;
  totalTracks: number;
  matchedInCache: number;
  unmatchedCount: number;
}

export interface BulkImportPlexPlaylistItemResult {
  plexPlaylistId: string;
  ok: boolean;
  playlist?: PlaylistDetail;
  totalTracks?: number;
  matchedInCache?: number;
  unmatchedCount?: number;
  error?: string;
}

export interface BulkImportPlexPlaylistsResult {
  imported: ImportPlexPlaylistResult[];
  failed: Array<{ plexPlaylistId: string; error: string }>;
  results: BulkImportPlexPlaylistItemResult[];
}

export interface MissingTrackRecord {
  id: number;
  playlistId: number;
  canonicalKey: string;
  recordingMbid: string | null;
  artist: string;
  title: string;
  hitCount: number;
  bestScore: number | null;
  lastSeenAt: string;
}

export interface LidarrProfileOption {
  id: number;
  name: string;
}

export interface LidarrRootFolderOption {
  id: number;
  path: string;
  freeSpace?: number;
}

export interface LidarrTestResult {
  ok: boolean;
  version?: string;
  qualityProfiles?: LidarrProfileOption[];
  metadataProfiles?: LidarrProfileOption[];
  rootFolders?: LidarrRootFolderOption[];
  error?: string;
}

export interface AddToLidarrResult {
  ok: boolean;
  alreadyExists?: boolean;
  artistName?: string;
  albumTitle?: string;
  releaseGroupMbid?: string;
  error?: string;
}
