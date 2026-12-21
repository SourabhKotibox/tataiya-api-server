import type { FastifyRequest } from 'fastify';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger';
import { getSignedObjectUrl, getS3PublicUrl, toSpacesCdnUrl } from './s3';
import { findDiskHlsMaster, toAbsoluteUrl } from './urlHelper';
import { calculateEpisodeStartSeconds } from './videoPreview';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_ROOT = path.resolve(__dirname, '../../uploads');

export type PlaybackFields = {
  trailerUrl: string | null;
  trailer: string | null;
  trailer_url: string | null;
  videoUrl: string | null;
  video_url: string | null;
  streamUrl: string | null;
  hlsUrl: string | null;
  playUrl: string | null;
  previewUrl: string | null;
  bannerVideo: string | null;
  video: string | null;
  startSeconds: number;
  startAt: number;
  startTime: number;
  seekTo: number;
  sourceStartSeconds: number;
  previewStartTime: number;
  previewStartSeconds: number;
  isEpisodePreview: boolean;
  isTrailer: boolean;
  videoQualities: Array<{ quality: string; url: string; size?: number }>;
};

export type MediaResolveDeps = {
  sign?: (key: string) => Promise<string>;
  publicUrl?: (key: string) => Promise<string>;
  localFileUrl?: (key: string) => string | null;
  absoluteLocal?: (request: FastifyRequest | null | undefined, value: string) => string | null;
};

const defaultDeps: MediaResolveDeps = {
  sign: (key) => getSignedObjectUrl(key),
  publicUrl: (key) => getS3PublicUrl(key),
  localFileUrl: (key) => {
    const rel = key.replace(/^\/+/, '');
    const abs = path.join(UPLOADS_ROOT, rel);
    if (!rel || rel.includes('..') || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return toAbsoluteUrl(null, `/uploads/${rel}`);
  },
  absoluteLocal: (request, value) => toAbsoluteUrl(request, value),
};

const nonempty = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;
  return trimmed;
};

/** Pull a Spaces/S3 object key out of a stored path or absolute URL. */
export function extractStorageKey(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;

  let pathPart = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }

  const match = decoded.match(/(?:^|\/)((?:media|hls|videos)\/[^?#]+)/i);
  if (match?.[1]) return match[1].replace(/^\/+/, '');

  if (/^https?:\/\//i.test(trimmed)) return null;

  const rel = trimmed.replace(/^\/+/, '').replace(/^uploads\//i, '');
  if (!rel || rel.includes('..')) return null;
  if (/^(media|hls|videos)\//i.test(rel)) return rel;
  return null;
}

export function isExternalEmbed(url: string): boolean {
  return /(?:youtu\.?be|youtube(?:-nocookie)?\.com|vimeo\.com|dailymotion\.com)/i.test(url);
}

export function contentIsSeries(banner?: any, content?: any): boolean {
  const contentType = String(content?.contentType || content?.type || content?._type || '');
  if (/movie/i.test(contentType) && !/show|series/i.test(contentType)) return false;
  const values = [contentType, banner?.contentType];
  if (values.some((value) => /series|tv[\s_-]?show|\bshow\b/i.test(String(value || '')))) return true;
  return !!content?.totalSeasons;
}

const isPlaylistUrl = (url: string) => /\.m3u8(?:[?#]|$)/i.test(url);

const playbackUrl = (url: string) => toSpacesCdnUrl(url);

/**
 * Turn a stored trailer/video value into an absolute URL ExoPlayer can open.
 * HLS stays on the public CDN so relative segments resolve. Progressive files
 * are signed (objects are private) and then pointed at the Spaces CDN host —
 * the origin host plays, but the first byte is several times slower.
 */
export async function resolveStoredMediaUrl(
  request: FastifyRequest | null | undefined,
  raw: string | null | undefined,
  deps: MediaResolveDeps = defaultDeps
): Promise<string | null> {
  const trimmed = nonempty(raw);
  if (!trimmed) return null;

  const key = extractStorageKey(trimmed);
  const playlist = isPlaylistUrl(key || trimmed);

  const fromRemote = async (): Promise<string | null> => {
    if (!key) return null;
    if (playlist && deps.publicUrl) {
      try {
        const pub = await deps.publicUrl(key);
        if (pub && /^https?:\/\//i.test(pub)) return playbackUrl(pub);
      } catch (error) {
        logger.warn({ error, key }, 'Public HLS URL failed; trying a signed URL');
      }
    }
    if (!playlist && deps.sign) {
      try {
        const signed = await deps.sign(key);
        if (signed && /^https?:\/\//i.test(signed)) return playbackUrl(signed);
      } catch (error) {
        logger.warn({ error, key }, 'Signed media URL failed; trying the public URL');
      }
    }
    if (deps.publicUrl) {
      try {
        const pub = await deps.publicUrl(key);
        if (pub && /^https?:\/\//i.test(pub)) return playbackUrl(pub);
      } catch (error) {
        logger.warn({ error, key }, 'Public media URL failed');
      }
    }
    return null;
  };

  const remote = await fromRemote();
  if (remote) return remote;

  if (key && deps.localFileUrl) {
    const local = deps.localFileUrl(key);
    if (local && /^https?:\/\//i.test(local)) return local;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const absolute = /^http:\/\/(?:www\.)?tataiya\.in/i.test(trimmed)
      ? trimmed.replace(/^http:\/\//i, 'https://')
      : trimmed;
    return playbackUrl(absolute);
  }

  const local = deps.absoluteLocal?.(request, trimmed) || null;
  return local && /^https?:\/\//i.test(local) ? local : null;
}

export function createRequestMediaResolver(request?: FastifyRequest | null) {
  const cache = new Map<string, Promise<string | null>>();
  return (raw: string | null | undefined) => {
    const key = nonempty(raw) || '';
    if (!key) return Promise.resolve(null);
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = resolveStoredMediaUrl(request, key);
    cache.set(key, pending);
    return pending;
  };
}

type PreviewInput = {
  bannerTrailer?: string | null;
  contentTrailer?: string | null;
  episodeTrailer?: string | null;
  episodeVideos?: Array<string | null | undefined>;
  contentVideos?: Array<string | null | undefined>;
  episodeDuration?: number | null;
  contentDuration?: number | null;
  episodeStartSeconds?: number | null;
  isSeries?: boolean;
};

async function firstResolved(
  values: Array<string | null | undefined>,
  resolve: (raw: string | null | undefined) => Promise<string | null>,
  accept: (url: string) => boolean
): Promise<string | null> {
  for (const value of values) {
    const resolved = await resolve(nonempty(value));
    if (resolved && accept(resolved)) return resolved;
  }
  return null;
}

const storageIdentity = (value?: string | null): string | null => {
  const raw = nonempty(value);
  if (!raw) return null;
  const key = extractStorageKey(raw);
  return (key || raw).split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
};

export async function resolveContentPlayback(
  input: PreviewInput,
  resolve: (raw: string | null | undefined) => Promise<string | null>
): Promise<PlaybackFields> {
  const trailerCandidates = [input.bannerTrailer, input.contentTrailer, input.isSeries ? input.episodeTrailer : null];
  const episodeVideos = input.isSeries ? input.episodeVideos || [] : [];
  const sourceVideos = [...episodeVideos, ...(input.contentVideos || [])];
  const sourceIds = new Set(
    sourceVideos.map((value) => storageIdentity(value)).filter((value): value is string => !!value)
  );

  // A real trailer playlist (or a transcode of that trailer) starts on the first
  // segment. A different progressive promo file is next. A "trailer" that is
  // actually the full episode/movie object is not a promo — play its HLS ladder
  // instead of the multi-gigabyte MP4.
  const hlsTrailer = await firstResolved(
    trailerCandidates,
    resolve,
    (url) => isPlaylistUrl(url) && !isExternalEmbed(url)
  );
  const distinctTrailer = hlsTrailer
    ? null
    : await firstResolved(trailerCandidates, resolve, (url) => {
        if (isExternalEmbed(url) || isPlaylistUrl(url)) return false;
        const id = storageIdentity(url);
        return !(id && sourceIds.has(id));
      });
  const trailerPick = hlsTrailer || distinctTrailer;
  const hlsSource = trailerPick
    ? null
    : await firstResolved(sourceVideos, resolve, (url) => isPlaylistUrl(url) && !isExternalEmbed(url));
  const fileFallback = trailerPick || hlsSource
    ? null
    : await firstResolved(sourceVideos, resolve, (url) => !isExternalEmbed(url));
  const embedTrailer = trailerPick || hlsSource || fileFallback
    ? null
    : await firstResolved(trailerCandidates, resolve, (url) => isExternalEmbed(url));

  const playable = trailerPick || hlsSource || fileFallback || embedTrailer;
  const isTrailer = !!trailerPick || (!hlsSource && !fileFallback && !!embedTrailer);
  const playableIsHls = !!(playable && isPlaylistUrl(playable));
  const usedEpisode = !trailerPick && !!playable && !!input.isSeries && episodeVideos.some((value) => nonempty(value));
  // Progressive files must start at byte 0. A 5-minute seek into a full MP4
  // forces the player to walk a huge index before the first frame. HLS can
  // open the segment at the preview offset directly.
  const startSeconds = isTrailer || !playableIsHls
    ? 0
    : (input.episodeStartSeconds && input.episodeStartSeconds > 0
        ? input.episodeStartSeconds
        : calculateEpisodeStartSeconds(input.episodeDuration || input.contentDuration || undefined));

  const qualities = playable
    ? [{ quality: 'auto', url: playable }, { quality: '720p', url: playable }]
    : [];

  return {
    trailerUrl: playable,
    trailer: playable,
    trailer_url: playable,
    videoUrl: playable,
    video_url: playable,
    streamUrl: playable,
    hlsUrl: playable,
    playUrl: playable,
    previewUrl: playable,
    bannerVideo: playable,
    video: playable,
    startSeconds,
    startAt: startSeconds,
    startTime: startSeconds,
    seekTo: startSeconds,
    sourceStartSeconds: startSeconds,
    previewStartTime: startSeconds,
    previewStartSeconds: startSeconds,
    isEpisodePreview: !isTrailer && !!playable && (!!usedEpisode || !input.isSeries),
    isTrailer,
    videoQualities: qualities,
  };
}

const diskMaster = (id: unknown, folder: 'episodes' | 'tv-shows' | 'movies') => {
  if (!id) return null;
  return findDiskHlsMaster(String(id), folder);
};

async function defaultTrailerHlsFinder(keys: string[]): Promise<string | null> {
  const { MediaFileModel } = await import('../models/MediaFile');
  const file = await MediaFileModel.findOne({
    s3Key: { $in: keys },
    hlsStatus: 'completed',
    hlsMasterPlaylistUrl: { $regex: /\.m3u8(?:[?#]|$)/i },
  })
    .select('hlsMasterPlaylistUrl')
    .lean();
  const playlist = file?.hlsMasterPlaylistUrl;
  return playlist && isPlaylistUrl(playlist) ? playlist : null;
}

/** HLS package for a trailer/source key, when transcoding has finished. */
export async function lookupReadyTrailerHls(
  values: Array<string | null | undefined>,
  findHls: (keys: string[]) => Promise<string | null> = defaultTrailerHlsFinder
): Promise<string | null> {
  const keys = [
    ...new Set(
      values
        .map((value) => (nonempty(value) ? extractStorageKey(value) : null))
        .filter((key): key is string => !!key)
    ),
  ];
  if (keys.length === 0) return null;
  try {
    const url = await findHls(keys);
    return url && isPlaylistUrl(url) ? url : null;
  } catch (error) {
    logger.warn({ error }, 'Banner trailer HLS lookup failed');
    return null;
  }
}

export async function playbackForDocuments(
  request: FastifyRequest | null | undefined,
  docs: { banner?: any; content?: any; episode?: any }
): Promise<PlaybackFields> {
  const { banner, content, episode } = docs;
  const isSeries = contentIsSeries(banner, content);
  const contentId = content?._id || content?.id;
  const episodeId = episode?._id || episode?.id;
  const resolve = createRequestMediaResolver(request);
  const trailerHls = await lookupReadyTrailerHls([
    banner?.trailerUrl,
    content?.trailerUrl,
    isSeries ? episode?.trailerUrl : null,
  ]);

  return resolveContentPlayback(
    {
      bannerTrailer: trailerHls || banner?.trailerUrl,
      contentTrailer: content?.trailerUrl,
      episodeTrailer: episode?.trailerUrl,
      episodeVideos: [
        episode?.hlsUrl,
        episode?.videoUrl,
        episode?.sourceVideoUrl,
        diskMaster(episodeId, 'episodes'),
      ],
      contentVideos: [
        content?.hlsUrl,
        content?.videoUrl,
        content?.sourceVideoUrl,
        banner?.videoUrl,
        banner?.hlsUrl,
        diskMaster(contentId, isSeries ? 'tv-shows' : 'movies'),
        diskMaster(contentId, 'episodes'),
      ],
      episodeDuration: episode?.duration,
      contentDuration: content?.duration || episode?.duration,
      episodeStartSeconds: episode?.sourceStartSeconds,
      isSeries,
    },
    resolve
  );
}

export async function loadFirstEpisodes(showIds: any[]): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const ids = (showIds || []).filter(Boolean);
  if (ids.length === 0) return map;

  const { EpisodeModel } = await import('../models/Episode');
  const episodes = await EpisodeModel.find({
    $or: [
      { tvShowId: { $in: ids } },
      { tvShowId: { $in: ids.map((id) => String(id)) } },
    ],
  })
    .sort({ season: 1, episode: 1 })
    .select('tvShowId trailerUrl hlsUrl sourceVideoUrl videoUrl duration sourceStartSeconds videoQualities')
    .lean();

  for (const episode of episodes) {
    const key = episode.tvShowId?.toString();
    if (key && !map.has(key)) map.set(key, episode);
  }
  return map;
}
