import type { TrackRepo } from '../db/trackRepo.js';
import type { PlaylistRepo } from '../db/playlistRepo.js';
import type { ListenBrainzClient } from './listenbrainzClient.js';
import type { LogBuffer } from './logBuffer.js';
import { buildCanonicalTrackKey } from './normalize.js';
import type {
  ChainStepEvent,
  ChainStopReason,
  LibraryTrack,
  PlaylistDetail,
} from '../../shared/types.js';

export interface PlaylistChainOptions {
  /** Number of similar candidates requested from ListenBrainz per hop */
  similarLimit?: number;
  /** Polite delay between ListenBrainz API calls (ms) */
  requestDelayMs?: number;
  /** Max allowed playlist size */
  maxLimit?: number;
  logger?: LogBuffer;
}

export interface GeneratePlaylistParams {
  seedRatingKey: string;
  limit: number;
  name?: string;
  onEvent?: (event: ChainStepEvent) => void;
  signal?: AbortSignal;
}

export interface GeneratePlaylistResult {
  playlist: PlaylistDetail;
  stopReason: ChainStopReason;
  hopsPerformed: number;
  totalCandidatesChecked: number;
  totalSkippedMissing: number;
  totalSkippedDuplicate: number;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class PlaylistChainService {
  private readonly similarLimit: number;
  private readonly requestDelayMs: number;
  private readonly maxLimit: number;
  private readonly logger?: LogBuffer;

  constructor(
    private readonly trackRepo: TrackRepo,
    private readonly playlistRepo: PlaylistRepo,
    private readonly listenBrainzClient: ListenBrainzClient,
    options: PlaylistChainOptions = {},
  ) {
    this.similarLimit = options.similarLimit ?? 100;
    this.requestDelayMs = options.requestDelayMs ?? 150;
    this.maxLimit = options.maxLimit ?? 200;
    this.logger = options.logger;
  }

  /**
   * Builds a playlist sequentially by chaining ListenBrainz `similar-recordings` calls:
   * 1. Start with the selected Plex seed track (resolving its MusicBrainz Recording MBID if needed).
   * 2. Fetch ordered similar recordings from ListenBrainz Labs.
   * 3. Walk candidates in order until one matches a track in the local Plex SQLite library
   *    (by MBID first, then normalized artist/title) that is not already in the playlist.
   * 4. Append the matched track to the local SQLite playlist and make it the next seed track.
   * 5. Repeat until `limit` is reached, cancelled, or no further local matches exist.
   */
  async generatePlaylist(params: GeneratePlaylistParams): Promise<GeneratePlaylistResult> {
    const seedTrack = this.trackRepo.getByRatingKey(params.seedRatingKey);
    if (!seedTrack) {
      throw new Error(`Seed track (${params.seedRatingKey}) was not found in the local Plex library.`);
    }

    const targetLimit = Math.floor(Number(params.limit));
    if (!Number.isFinite(targetLimit) || targetLimit < 1 || targetLimit > this.maxLimit) {
      throw new Error(`Playlist limit must be an integer between 1 and ${this.maxLimit}.`);
    }

    const playlistName =
      params.name?.trim() || `${seedTrack.title} — ${seedTrack.artist} Radio`;

    const created = this.playlistRepo.createPlaylist({
      name: playlistName,
      seedRatingKey: seedTrack.ratingKey,
      targetLimit,
      status: 'building',
    });

    const playlistId = created.id;

    // Add seed track as track #1 (position 0)
    const seedEntry = this.playlistRepo.appendTrack(playlistId, {
      ratingKey: seedTrack.ratingKey,
      title: seedTrack.title,
      artist: seedTrack.artist,
      album: seedTrack.album,
      durationMs: seedTrack.durationMs,
      thumb: seedTrack.thumb,
      matchScore: null,
      sourceSeedRatingKey: null,
      candidateRank: null,
    });

    const usedRatingKeys = new Set<string>([seedTrack.ratingKey]);
    const usedCanonicalKeys = new Set<string>([
      buildCanonicalTrackKey(seedTrack.artist, seedTrack.title),
    ]);

    params.onEvent?.({
      type: 'started',
      playlistId,
      currentCount: 1,
      targetLimit,
      seedTrack: {
        ratingKey: seedTrack.ratingKey,
        title: seedTrack.title,
        artist: seedTrack.artist,
      },
      addedTrack: seedEntry,
      message: `Started chain from "${seedTrack.title}" by ${seedTrack.artist}`,
    });

    this.logger?.info(
      'playlist-chain',
      `Building "${playlistName}" (target ${targetLimit}) from "${seedTrack.title}" by ${seedTrack.artist} (mbid: ${seedTrack.mbid ?? 'none'})`,
    );

    let currentSeed: LibraryTrack = seedTrack;
    let currentCount = 1;
    let hopsPerformed = 0;
    let totalCandidatesChecked = 0;
    let totalSkippedMissing = 0;
    let totalSkippedDuplicate = 0;
    let stopReason: ChainStopReason = 'limit_reached';

    try {
      while (currentCount < targetLimit) {
        if (params.signal?.aborted) {
          stopReason = 'cancelled';
          break;
        }

        if (hopsPerformed > 0 && this.requestDelayMs > 0) {
          await sleep(this.requestDelayMs, params.signal);
        }

        hopsPerformed += 1;

        const hadExistingMbid = Boolean(currentSeed.mbid);
        let seedMbid = currentSeed.mbid;
        if (!seedMbid) {
          seedMbid = await this.listenBrainzClient.resolveRecordingMbid({
            artist: currentSeed.artist,
            track: currentSeed.title,
            signal: params.signal,
          });
          if (seedMbid) {
            this.trackRepo.setMbid(currentSeed.ratingKey, seedMbid);
            currentSeed = { ...currentSeed, mbid: seedMbid };
            this.logger?.info(
              'playlist-chain',
              `Resolved MBID ${seedMbid} for "${currentSeed.title}" by ${currentSeed.artist}`,
            );
          }
        }

        if (!seedMbid) {
          stopReason = 'dead_end';
          this.logger?.warn(
            'playlist-chain',
            `Hop #${hopsPerformed}: Could not resolve MusicBrainz Recording ID for "${currentSeed.title}" by ${currentSeed.artist}.`,
          );
          params.onEvent?.({
            type: 'dead_end',
            playlistId,
            currentCount,
            targetLimit,
            seedTrack: {
              ratingKey: currentSeed.ratingKey,
              title: currentSeed.title,
              artist: currentSeed.artist,
            },
            candidatesChecked: 0,
            skippedMissing: 0,
            skippedDuplicate: 0,
            stopReason: 'dead_end',
            message: `Could not find a MusicBrainz Recording ID for "${currentSeed.title}" by ${currentSeed.artist}.`,
          });
          break;
        }

        let similar = await this.listenBrainzClient.getSimilarTracks({
          mbid: seedMbid,
          limit: this.similarLimit,
          signal: params.signal,
        });

        // If Plex's stored MBID had no ListenBrainz similarity data, try resolving via recording-search
        if (similar.length === 0 && hadExistingMbid) {
          this.logger?.info(
            'playlist-chain',
            `Hop #${hopsPerformed}: 0 similar tracks for stored MBID ${seedMbid}; trying ListenBrainz recording search for "${currentSeed.title}" by ${currentSeed.artist}...`,
          );
          const fallbackMbid = await this.listenBrainzClient.resolveRecordingMbid({
            artist: currentSeed.artist,
            track: currentSeed.title,
            signal: params.signal,
          });
          if (fallbackMbid && fallbackMbid !== seedMbid) {
            const fallbackSimilar = await this.listenBrainzClient.getSimilarTracks({
              mbid: fallbackMbid,
              limit: this.similarLimit,
              signal: params.signal,
            });
            if (fallbackSimilar.length > 0) {
              seedMbid = fallbackMbid;
              this.trackRepo.setMbid(currentSeed.ratingKey, fallbackMbid);
              currentSeed = { ...currentSeed, mbid: fallbackMbid };
              similar = fallbackSimilar;
              this.logger?.info(
                'playlist-chain',
                `Fallback MBID ${fallbackMbid} returned ${similar.length} similar tracks.`,
              );
            }
          }
        }

        let matchedNext: LibraryTrack | null = null;
        let matchedScore = 0;
        let matchedRank = 0;
        let hopChecked = 0;
        let hopSkippedMissing = 0;
        let hopSkippedDuplicate = 0;

        for (let i = 0; i < similar.length; i += 1) {
          const candidate = similar[i]!;
          hopChecked += 1;
          totalCandidatesChecked += 1;

          const candidateCanonical = buildCanonicalTrackKey(candidate.artist, candidate.name);
          if (usedCanonicalKeys.has(candidateCanonical)) {
            hopSkippedDuplicate += 1;
            totalSkippedDuplicate += 1;
            continue;
          }

          let localMatch =
            (candidate.mbid
              ? this.trackRepo.findByMbid(candidate.mbid, usedRatingKeys)
              : null) ??
            this.trackRepo.findMatch(candidate.artist, candidate.name, usedRatingKeys);

          if (!localMatch) {
            // Check whether it missed because every local copy was already used vs truly missing
            const anyLocal =
              (candidate.mbid ? this.trackRepo.findByMbid(candidate.mbid) : null) ??
              this.trackRepo.findMatch(candidate.artist, candidate.name);
            if (anyLocal) {
              hopSkippedDuplicate += 1;
              totalSkippedDuplicate += 1;
            } else {
              hopSkippedMissing += 1;
              totalSkippedMissing += 1;
            }
            continue;
          }

          const localCanonical = buildCanonicalTrackKey(localMatch.artist, localMatch.title);
          if (usedRatingKeys.has(localMatch.ratingKey) || usedCanonicalKeys.has(localCanonical)) {
            hopSkippedDuplicate += 1;
            totalSkippedDuplicate += 1;
            continue;
          }

          if (!localMatch.mbid && candidate.mbid) {
            this.trackRepo.setMbid(localMatch.ratingKey, candidate.mbid);
            localMatch = { ...localMatch, mbid: candidate.mbid };
          }

          matchedNext = localMatch;
          matchedScore = candidate.match;
          matchedRank = i + 1;
          break;
        }

        if (!matchedNext) {
          stopReason = 'dead_end';
          this.logger?.warn(
            'playlist-chain',
            `Hop #${hopsPerformed}: Dead end after "${currentSeed.title}" by ${currentSeed.artist} (${similar.length} similar from ListenBrainz, ${hopChecked} checked, ${hopSkippedMissing} missing locally, ${hopSkippedDuplicate} duplicate).`,
          );
          params.onEvent?.({
            type: 'dead_end',
            playlistId,
            currentCount,
            targetLimit,
            seedTrack: {
              ratingKey: currentSeed.ratingKey,
              title: currentSeed.title,
              artist: currentSeed.artist,
            },
            candidatesChecked: hopChecked,
            skippedMissing: hopSkippedMissing,
            skippedDuplicate: hopSkippedDuplicate,
            stopReason: 'dead_end',
            message: `No more matching tracks found after "${currentSeed.title}" (${hopChecked} ListenBrainz candidates checked).`,
          });
          break;
        }

        const addedEntry = this.playlistRepo.appendTrack(playlistId, {
          ratingKey: matchedNext.ratingKey,
          title: matchedNext.title,
          artist: matchedNext.artist,
          album: matchedNext.album,
          durationMs: matchedNext.durationMs,
          thumb: matchedNext.thumb,
          matchScore: matchedScore,
          sourceSeedRatingKey: currentSeed.ratingKey,
          candidateRank: matchedRank,
        });

        usedRatingKeys.add(matchedNext.ratingKey);
        usedCanonicalKeys.add(buildCanonicalTrackKey(matchedNext.artist, matchedNext.title));
        currentCount += 1;

        const previousSeed = currentSeed;
        currentSeed = matchedNext;

        this.logger?.info(
          'playlist-chain',
          `Hop #${hopsPerformed}: Added "${matchedNext.title}" by ${matchedNext.artist} (rank #${matchedRank}/${similar.length}, skipped ${hopSkippedMissing} missing, ${hopSkippedDuplicate} dup).`,
        );

        params.onEvent?.({
          type: 'hop',
          playlistId,
          currentCount,
          targetLimit,
          seedTrack: {
            ratingKey: previousSeed.ratingKey,
            title: previousSeed.title,
            artist: previousSeed.artist,
          },
          addedTrack: addedEntry,
          candidatesChecked: hopChecked,
          skippedMissing: hopSkippedMissing,
          skippedDuplicate: hopSkippedDuplicate,
          message: `Added #${currentCount}: "${matchedNext.title}" by ${matchedNext.artist} (ListenBrainz rank #${matchedRank})`,
        });
      }
    } catch (err) {
      if (params.signal?.aborted) {
        stopReason = 'cancelled';
      } else {
        this.playlistRepo.updatePlaylist(playlistId, {
          status: 'draft',
          stopReason: 'error',
        });
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.error('playlist-chain', `Playlist build failed: ${message}`, err);
        params.onEvent?.({
          type: 'error',
          playlistId,
          currentCount,
          targetLimit,
          stopReason: 'error',
          message,
        });
        throw err;
      }
    }

    this.playlistRepo.updatePlaylist(playlistId, {
      status: 'draft',
      stopReason,
    });

    const finalPlaylist = this.playlistRepo.getPlaylist(playlistId);
    if (!finalPlaylist) {
      throw new Error('Failed to load generated playlist from database.');
    }

    if (stopReason === 'cancelled') {
      params.onEvent?.({
        type: 'cancelled',
        playlistId,
        currentCount,
        targetLimit,
        stopReason,
        message: `Chaining cancelled at ${currentCount} of ${targetLimit} tracks. Draft saved locally.`,
      });
    } else if (stopReason === 'limit_reached') {
      params.onEvent?.({
        type: 'completed',
        playlistId,
        currentCount,
        targetLimit,
        stopReason,
        message: `Playlist complete with ${currentCount} tracks.`,
      });
    }

    return {
      playlist: finalPlaylist,
      stopReason,
      hopsPerformed,
      totalCandidatesChecked,
      totalSkippedMissing,
      totalSkippedDuplicate,
    };
  }
}
