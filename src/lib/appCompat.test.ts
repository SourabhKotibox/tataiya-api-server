import assert from 'node:assert/strict';
import test from 'node:test';
import { describePlanPeriod, websitePlanPeriod } from './planPeriod';
import {
  contentIsSeries,
  extractStorageKey,
  lookupReadyTrailerHls,
  resolveContentPlayback,
  resolveStoredMediaUrl,
} from './bannerPlayback';
import { ffmpegThreadCount, rememberBounded } from './spawnCapture';

const signDeps = {
  sign: async (key: string) => `https://signed.example/${key}?X-Amz-Signature=test`,
  publicUrl: async (key: string) => `https://cdn.example/${key}`,
  localFileUrl: () => null,
  absoluteLocal: () => null,
};

test('storage keys are not rewritten as /uploads paths', async () => {
  const relative = await resolveStoredMediaUrl(null, 'media/trailers/hero.mp4', signDeps);
  assert.equal(relative, 'https://signed.example/media/trailers/hero.mp4?X-Amz-Signature=test');

  const hostPrefixed = await resolveStoredMediaUrl(
    null,
    'https://tataiya.in/uploads/media/trailers/hero.mp4',
    signDeps
  );
  assert.equal(hostPrefixed, 'https://signed.example/media/trailers/hero.mp4?X-Amz-Signature=test');
  assert.equal(extractStorageKey('https://bucket.s3.amazonaws.com/hls/movies/1/master.m3u8'), 'hls/movies/1/master.m3u8');
});

test('HLS playlists use the public URL so relative segments stay reachable', async () => {
  const hls = await resolveStoredMediaUrl(null, 'hls/movies/abc/master.m3u8', signDeps);
  assert.equal(hls, 'https://cdn.example/hls/movies/abc/master.m3u8');
});

test('signed Spaces originals are served from the CDN host', async () => {
  const signed = await resolveStoredMediaUrl(null, 'media/trailers/hero.mp4', {
    sign: async (key) =>
      `https://tataiya.sgp1.digitaloceanspaces.com/${key}?X-Amz-Signature=abc&X-Amz-Credential=DO00%2Fexample`,
    publicUrl: async (key) => `https://tataiya.sgp1.cdn.digitaloceanspaces.com/${key}`,
    localFileUrl: () => null,
    absoluteLocal: () => null,
  });
  assert.equal(
    signed,
    'https://tataiya.sgp1.cdn.digitaloceanspaces.com/media/trailers/hero.mp4?X-Amz-Signature=abc&X-Amz-Credential=DO00%2Fexample'
  );
});

test('completed trailer transcodes are preferred over the original file', async () => {
  const found = await lookupReadyTrailerHls(
    ['https://tataiya.sgp1.digitaloceanspaces.com/media/trailers/hero.mp4?X-Amz-Signature=abc'],
    async (keys) => {
      assert.deepEqual(keys, ['media/trailers/hero.mp4']);
      return 'https://tataiya.sgp1.cdn.digitaloceanspaces.com/hls/media/1/index.m3u8';
    }
  );
  assert.equal(found, 'https://tataiya.sgp1.cdn.digitaloceanspaces.com/hls/media/1/index.m3u8');

  const ignored = await lookupReadyTrailerHls(['https://cdn.example/posters/hero.jpg'], async () => {
    throw new Error('finder should not run without a storage key');
  });
  assert.equal(ignored, null);
});

test('banner playback prefers a direct trailer, then episode, then the movie', async () => {
  const resolve = async (raw: string | null | undefined) => {
    if (!raw) return null;
    if (raw.startsWith('http')) return raw;
    return `https://cdn.example/${raw}`;
  };

  const withTrailer = await resolveContentPlayback(
    {
      contentTrailer: 'media/trailers/movie.mp4',
      contentVideos: ['hls/movies/1/master.m3u8'],
      isSeries: false,
    },
    resolve
  );
  assert.equal(withTrailer.videoUrl, 'https://cdn.example/media/trailers/movie.mp4');
  assert.equal(withTrailer.hlsUrl, withTrailer.videoUrl);
  assert.equal(withTrailer.trailerUrl, withTrailer.videoUrl);
  assert.equal(withTrailer.isTrailer, true);
  assert.equal(withTrailer.startSeconds, 0);

  const series = await resolveContentPlayback(
    {
      episodeTrailer: null,
      episodeVideos: ['media/episodes/ep1.mp4'],
      contentVideos: [],
      episodeDuration: 1200,
      isSeries: true,
    },
    resolve
  );
  assert.equal(series.videoUrl, 'https://cdn.example/media/episodes/ep1.mp4');
  assert.equal(series.isTrailer, false);
  assert.equal(series.isEpisodePreview, true);

  const movie = await resolveContentPlayback(
    {
      contentVideos: ['https://cdn.example/movies/full.mp4'],
      isSeries: false,
      contentDuration: 5400,
    },
    resolve
  );
  assert.equal(movie.playUrl, 'https://cdn.example/movies/full.mp4');
  assert.equal(movie.isTrailer, false);

  const youtube = await resolveContentPlayback(
    {
      contentTrailer: 'https://www.youtube.com/watch?v=abcdefghijk',
      contentVideos: ['media/movies/full.mp4'],
      isSeries: false,
    },
    resolve
  );
  assert.equal(youtube.videoUrl, 'https://cdn.example/media/movies/full.mp4');

  const fullFileStoredAsTrailer = await resolveContentPlayback(
    {
      bannerTrailer: 'media/episodes/ep1.mp4',
      episodeVideos: ['hls/episodes/ep1/master.m3u8', 'media/episodes/ep1.mp4'],
      episodeDuration: 1200,
      isSeries: true,
    },
    resolve
  );
  assert.equal(fullFileStoredAsTrailer.videoUrl, 'https://cdn.example/hls/episodes/ep1/master.m3u8');
  assert.equal(fullFileStoredAsTrailer.hlsUrl, fullFileStoredAsTrailer.videoUrl);
  assert.equal(fullFileStoredAsTrailer.isTrailer, false);
  assert.equal(fullFileStoredAsTrailer.isEpisodePreview, true);
  assert.equal(fullFileStoredAsTrailer.startSeconds, 600);

  assert.equal(series.startSeconds, 0);
});

test('series, tv shows and movies are distinguished from each other', () => {
  assert.equal(contentIsSeries({ contentType: 'series' }, { contentType: 'tvShow' }), true);
  assert.equal(contentIsSeries({ contentType: 'tvShow' }, { _type: 'show' }), true);
  assert.equal(contentIsSeries({ contentType: 'tvShow' }, { contentType: 'movie' }), false);
  assert.equal(contentIsSeries({ contentType: 'movie' }, { contentType: 'movie' }), false);
});

test('plan period labels are not monthly for every duration', () => {
  assert.equal(describePlanPeriod('Month', 1).duration, 'monthly');
  assert.equal(describePlanPeriod('Months', 3).duration, '3 months');
  assert.equal(describePlanPeriod('Months', 6).billingPeriod, '6 months');
  assert.equal(describePlanPeriod('Months', 12).duration, 'yearly');
  assert.equal(describePlanPeriod('Year', 1).period, 'yearly');
  assert.equal(describePlanPeriod('Week', 2).duration, '2 weeks');
  assert.equal(describePlanPeriod('Months', 6).durationValue, 6);
  assert.notEqual(describePlanPeriod('Months', 6).duration.toLowerCase(), 'monthly');
  assert.notEqual(describePlanPeriod('Months', 12).duration.toLowerCase(), 'monthly');
});

test('website plan suffix is Month, 3 Months, 6 Months, or Year', () => {
  assert.deepEqual(websitePlanPeriod('Month', 1), { suffix: 'Month', unit: 'Month', count: 1 });
  assert.deepEqual(websitePlanPeriod('Months', 3), { suffix: '3 Months', unit: 'Months', count: 3 });
  assert.deepEqual(websitePlanPeriod('Month', 6), { suffix: '6 Months', unit: 'Months', count: 6 });
  assert.deepEqual(websitePlanPeriod('Months', 12), { suffix: 'Year', unit: 'Year', count: 1 });
  assert.deepEqual(websitePlanPeriod('Year', 1), { suffix: 'Year', unit: 'Year', count: 1 });
  assert.equal(describePlanPeriod('Months', 3).duration, '3 months');
});

test('ffmpeg stderr capture stays bounded and threads default to one', () => {
  let text = '';
  for (let i = 0; i < 1000; i++) text = rememberBounded(text, 'x'.repeat(1000), 24 * 1024);
  assert.equal(text.length, 24 * 1024);
  const previous = process.env.FFMPEG_THREADS;
  delete process.env.FFMPEG_THREADS;
  assert.equal(ffmpegThreadCount(), '1');
  process.env.FFMPEG_THREADS = '4';
  assert.equal(ffmpegThreadCount(), '4');
  if (previous === undefined) delete process.env.FFMPEG_THREADS;
  else process.env.FFMPEG_THREADS = previous;
});
