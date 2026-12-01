// Assembles the download/availability status shown on the /manage series page:
// which qBittorrent torrents belong to this series (matched by title), their
// progress, and which episodes are already live on the public portal.

import { qbitConfigured, qbitList, type QbitTorrent } from './qbit.js'
import { getAllPortalItems, type PortalSection } from './portalDb.js'
import { getSeriesById } from './db.js'
import { jellyfinConfigured, jfJson, type JfItem, type JfMediaStream } from './jellyfin.js'

const norm = (s: unknown): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const STOP = new Set([
  'the', 'a', 'an', 'of', 'no', 'to', 'wa', 'ga', 'season', 'part', 'ova', 'movie',
  '1080p', '720p', '480p', '2160p', 'batch', 'bd', 'bluray', 'web', 'dual', 'audio',
])

function tokens(s: string): string[] {
  return norm(s)
    .split(' ')
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t))
}

/** Total character mass of a token set — the denominator for length-weighted
 * overlap (long words are rarer, so they identify a series more strongly). */
const weigh = (toks: string[]): number => toks.reduce((n, t) => n + t.length, 0)

/** Fraction of the series's distinctive token *mass* present in a candidate,
 * weighted by word length rather than word count. A plain word-count fraction
 * lets a short filler token that happens to be a substring of an unrelated
 * title carry a full point — e.g. "Lucky Star OVA" (tokens lucky/star) scores
 * 1/2 = 0.5 against Re:Zero's "-Starting Life…-" because "star" ⊂ "starting",
 * which is enough to steal every Re:Zero episode. Charging by length makes that
 * lone short match worth only 4/9 ≈ 0.44, below the threshold, while a real
 * name-only match ("Inuyashiki - 10") still clears it. Mirrors the fix in
 * enrich.indexer-match's token matcher.
 *
 * Length weighting alone still lets one long common word carry a short title:
 * "Moon Knight" is 6/10 "knight", so "The Exiled Heavy Knight…" scored 0.6 and
 * Moon Knight claimed all 22 of its episodes (and so never sourced its own).
 * A lone matching word therefore only counts when it is the title's leading
 * word — the "Inuyashiki - 10" short-name case — never a trailing one. */
export function overlap(candidate: string, seriesTokens: string[]): number {
  if (seriesTokens.length === 0) return 0
  const c = norm(candidate)
  const present = seriesTokens.filter((t) => c.includes(t))
  if (seriesTokens.length > 1 && present.length === 1 && present[0] !== seriesTokens[0]) return 0
  return weigh(present) / weigh(seriesTokens)
}

/**
 * Best token overlap of a candidate against any of the series' title variants
 * (romaji / English / Japanese). Release names use whichever title the group
 * preferred — e.g. a dual-audio "Frieren - Beyond Journey's End" release matches
 * on the English variant even though our catalog title is romaji "Sousou no
 * Frieren", which alone would score too low to show up.
 */
function bestOverlap(candidate: string, variantTokens: string[][]): number {
  let best = 0
  for (const toks of variantTokens) best = Math.max(best, overlap(candidate, toks))
  return best
}

function isBatch(name: string): boolean {
  return /\bbatch\b|\bcomplete(?:d)?\b|\bseason\b|\(\s*\d{1,4}\s*[-~]\s*\d{1,4}\s*\)/i.test(name)
}

function parseEpisode(raw: string): number | null {
  // A single-file torrent is named after its file; drop the extension so
  // "Show - 343.mkv" reaches the end-of-string branch below.
  const name = raw.replace(/\.(?:mkv|mp4|m4v|avi|webm|ts|m2ts)$/i, '')
  if (/\(\s*\d{1,4}\s*[-~]\s*\d{1,4}\s*\)/.test(name)) return null
  let m = name.match(/\bS\d{1,2}\s*E(\d{1,4})\b/i)
  if (m) return Number(m[1])
  m = name.match(/\bEP?(\d{1,4})\b/i)
  if (m) return Number(m[1])
  m = name.match(/\s-\s(\d{1,4})(?:v\d)?\s*(?:\[|\(|$)/i)
  if (m) return Number(m[1])
  return null
}

/** Season from a release name ("S04E01", "Season 4"). Null when unmarked. */
function parseSeason(name: string): number | null {
  let m = name.match(/\bS(\d{1,2})\s*E\d{1,4}\b/i)
  if (m) return Number(m[1])
  m = name.match(/\bSeason\s*(\d{1,2})\b/i)
  if (m) return Number(m[1])
  m = name.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i)
  if (m) return Number(m[1])
  return null
}

export interface SeriesDownload {
  hash: string
  name: string
  state: string
  progress: number
  dlspeed: number
  size: number
  numSeeds: number
  eta: number
  isBatch: boolean
  episode: number | null
  /** Parsed from the release name when present (Season 7 / S07). */
  season: number | null
}

export interface SeriesDownloadStatus {
  qbitConfigured: boolean
  qbitError: string | null
  torrents: SeriesDownload[]
  // episode number -> portal watch id (episode is live on the public site)
  siteEpisodes: Record<string, string>
  // True when the qBittorrent query was skipped because every expected episode
  // is already on site — the pipeline is done, so torrent state is moot.
  qbitSkipped?: boolean
  // Jellyfin Series id for the public portal's /series/:id page, when this
  // catalog row is actually on the Public collection — null otherwise.
  portalSeriesId: string | null
}

function variantTokensForSeries(series: {
  title: string
  title_english?: string | null
  title_japanese?: string | null
}): string[][] {
  return [series.title, series.title_english, series.title_japanese]
    .filter((t): t is string => !!t)
    .map(tokens)
    .filter((t) => t.length > 0)
}

/**
 * Portal-scoped Series match only (mal_id, then title overlap) — no live
 * Jellyfin fallback, since a series absent from the Public collection has no
 * public page to link to.
 *
 * Local and synchronous, which is why the catalog list can afford it per row:
 * TV rows need it to find the show's seasons, which for a TMDB title live in
 * the library rather than in sibling catalog rows the way anime cours do.
 */
export function resolvePortalSeriesId(
  series: {
    mal_id?: number | null
    title: string
    title_english?: string | null
    title_japanese?: string | null
  },
  portalItems: ReturnType<typeof getAllPortalItems>,
): string | null {
  const variantTokens = variantTokensForSeries(series)
  const seriesItems = portalItems.filter((it) => it.type === 'Series')
  if (series.mal_id != null) {
    const byMal = seriesItems.find((it) => it.mal_id === series.mal_id)
    if (byMal) return byMal.id
  }
  let best = 0
  let bestId: string | null = null
  for (const it of seriesItems) {
    const s = bestOverlap(it.name, variantTokens)
    if (s > best && s >= 0.5) {
      best = s
      bestId = it.id
    }
  }
  return bestId
}

/** Match site episodes + torrents for one series against shared portal/qBit snapshots.
 * When `tvdb_season` is set (a cour in a multi-season franchise), only that JF
 * season's episodes count as on-site — IndexNumber alone collides across seasons.
 *
 * `siteEpisodes` is keyed by **MAL per-cour** episode number, matching how every
 * consumer looks it up (the episodes list, the chase target). Jellyfin numbers a
 * split season absolutely (Mushoku S1 = 23 eps = two MAL cours of 11 + 12), so we
 * reverse `episode_offset` and drop anything outside this cour's own 1..`episodes`
 * range — otherwise a cour claims its sibling's episodes (the "23/11 playable"
 * bug) and an offset cour reads its siblings' ids for its own numbers. */
export function matchSeriesDownloads(
  series: {
    mal_id?: number | null
    section?: PortalSection
    title: string
    title_english?: string | null
    title_japanese?: string | null
    tvdb_season?: number | null
    episode_offset?: number | null
    episodes?: number | null
    /** Release year — disambiguates a film from its sequel on the portal. */
    year?: number | null
  },
  portalItems: ReturnType<typeof getAllPortalItems>,
  rawTorrents: QbitTorrent[] | null,
  qbit: { configured: boolean; error: string | null },
): SeriesDownloadStatus {
  const variantTokens = variantTokensForSeries(series)
  const season = series.tvdb_season ?? null
  const offset = series.episode_offset ?? 0
  // Only a cour that actually sits inside a shared season needs range-clamping;
  // without a season mapping the JF numbers are already this row's own.
  const courLength = season != null && series.episodes != null && series.episodes > 0 ? series.episodes : null
  const siteEpisodes: Record<string, string> = {}
  const tvShow = series.section === 'tv'
  for (const it of portalItems) {
    if (it.type !== 'Episode' || it.index_number == null) continue
    if (season != null && it.parent_index_number !== season) continue
    const number = season != null ? it.index_number - offset : it.index_number
    // Before this cour starts, or past its end — belongs to a sibling cour.
    if (number < 1) continue
    if (courLength != null && number > courLength) continue
    if (bestOverlap(it.series_name ?? it.name, variantTokens) < 0.5) continue
    // Western TV is one catalog row per show, so IndexNumber collides across
    // seasons (S1E1 vs S7E1). Key those as "season:episode"; anime cours stay
    // on the bare episode number the rest of the chase pipeline already uses.
    const key =
      tvShow && it.parent_index_number != null ? `${it.parent_index_number}:${number}` : String(number)
    siteEpisodes[key] = it.id
  }
  // A film is a portal item in its own right, not a parent with episodes: the
  // loop above only ever matches `Episode`s, so the movies section reported
  // "On site: Not yet" even with the film live on the portal. Resolve the Movie
  // item itself and record it as the section's single on-site unit.
  let portalSeriesId = resolvePortalSeriesId(series, portalItems)
  if (series.section === 'movies') {
    // Token overlap alone cannot separate a film from its sequel: `tokens()`
    // drops bare numerals, so "Iron Man" and "Iron Man 2" both reduce to
    // [iron, man] and both score 1.0 — the sequel would link to the original.
    // Rank an exact normalised-title match, then a production-year agreement,
    // above raw overlap.
    const wantYear = series.year ?? null
    const titles = [series.title, series.title_english, series.title_japanese]
      .filter((t): t is string => !!t)
      .map(norm)
    let best: { id: string; rank: number } | null = null
    for (const it of portalItems) {
      if (it.type !== 'Movie') continue
      const score = bestOverlap(it.name, variantTokens)
      if (score < 0.5) continue
      const exact = titles.includes(norm(it.name)) ? 2 : 0
      const yearOk = wantYear != null && it.production_year === wantYear ? 1 : 0
      const rank = exact + yearOk + score
      if (!best || rank > best.rank) best = { id: it.id, rank }
    }
    if (best) {
      siteEpisodes.movie = best.id
      portalSeriesId = best.id
    }
  }

  if (!qbit.configured || rawTorrents == null) {
    return {
      qbitConfigured: qbit.configured,
      qbitError: qbit.error,
      torrents: [],
      siteEpisodes,
      portalSeriesId,
    }
  }

  const torrents: SeriesDownload[] = rawTorrents
    .filter((t) => {
      if (bestOverlap(t.name, variantTokens) < 0.6) return false
      // Cour rows: drop releases tagged for a different season (S03 vs S04).
      if (season != null) {
        const s = parseSeason(t.name)
        if (s != null && s !== season) return false
      }
      return true
    })
    .map((t) => ({
      hash: t.hash,
      name: t.name,
      state: t.state,
      progress: t.progress,
      dlspeed: t.dlspeed,
      size: t.size,
      numSeeds: t.num_seeds,
      eta: t.eta,
      isBatch: isBatch(t.name),
      episode: parseEpisode(t.name),
      season: parseSeason(t.name),
    }))
    .sort((a, b) => b.progress - a.progress)

  return { qbitConfigured: true, qbitError: qbit.error, torrents, siteEpisodes, portalSeriesId }
}

export async function getSeriesDownloadStatus(
  seriesId: number,
  opts: {
    /** Skip the (slow while busy) qBittorrent query — the caller has already
     * determined nothing is chase-worthy right now (e.g. every episode is on
     * site, or the next one isn't due yet), so the portal match alone answers
     * everything callers need. */
    skipQbit?: boolean
  } = {},
): Promise<SeriesDownloadStatus> {
  const series = getSeriesById(seriesId)
  const portalItems = getAllPortalItems()
  if (!series) {
    return {
      qbitConfigured: qbitConfigured(),
      qbitError: null,
      torrents: [],
      siteEpisodes: {},
      portalSeriesId: null,
    }
  }

  if (!qbitConfigured()) {
    return matchSeriesDownloads(series, portalItems, null, { configured: false, error: null })
  }

  if (opts.skipQbit) {
    const stub = matchSeriesDownloads(series, portalItems, null, { configured: true, error: null })
    return { ...stub, torrents: [], qbitSkipped: true }
  }

  let raw: QbitTorrent[] = []
  let qbitError: string | null = null
  try {
    raw = await qbitList()
  } catch (e) {
    qbitError = e instanceof Error ? e.message : 'qBittorrent unavailable'
  }

  return matchSeriesDownloads(series, portalItems, raw, { configured: true, error: qbitError })
}

/** One portal scan + one qBit list, then per-series matches (for list chase chips). */
export async function getSeriesDownloadStatusBatch(
  seriesList: Array<{
    id: number
    title: string
    title_english?: string | null
    title_japanese?: string | null
    tvdb_season?: number | null
  }>,
): Promise<Map<number, SeriesDownloadStatus>> {
  const portalItems = getAllPortalItems()
  const out = new Map<number, SeriesDownloadStatus>()

  let raw: QbitTorrent[] | null = null
  let qbitError: string | null = null
  const configured = qbitConfigured()
  if (configured) {
    try {
      raw = await qbitList()
    } catch (e) {
      qbitError = e instanceof Error ? e.message : 'qBittorrent unavailable'
      raw = []
    }
  }

  for (const series of seriesList) {
    out.set(
      series.id,
      matchSeriesDownloads(series, portalItems, raw, { configured, error: qbitError }),
    )
  }
  return out
}

// ── Per-episode library media facts (what's actually on the server) ──────────
// Distinct from the qBittorrent download list above: this reflects the *files in
// the library* (after import/mux), so the manage page shows real codecs/audio.

const LANG_NAMES: Record<string, string> = {
  eng: 'English', jpn: 'Japanese', jap: 'Japanese', spa: 'Spanish', fre: 'French',
  ger: 'German', por: 'Portuguese', ita: 'Italian', kor: 'Korean', chi: 'Chinese',
  zho: 'Chinese', rus: 'Russian', ara: 'Arabic', und: 'Unknown',
}
const langLabel = (c?: string): string =>
  c ? (LANG_NAMES[c.toLowerCase()] || c.toUpperCase()) : 'Unknown'
const chLabel = (n?: number): string =>
  n === 1 ? 'Mono' : n === 2 ? 'Stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? `${n}ch` : ''
// Height → a familiar resolution label.
function resLabel(h?: number, w?: number): string {
  if (!h) return ''
  if (h >= 2000) return '4K'
  if (h >= 1000) return '1080p'
  if (h >= 700) return '720p'
  if (h >= 500) return '576p'
  if (h >= 380) return '480p'
  return w && h ? `${w}×${h}` : `${h}p`
}

export interface EpisodeAudio { lang: string; label: string; codec: string; channels: string; def: boolean }
export interface EpisodeMedia {
  id: string
  episode: number | null
  /** Jellyfin ParentIndexNumber — set for TV so S1E1 and S7E1 don't collide. */
  season: number | null
  resolution: string
  videoCodec: string
  audio: EpisodeAudio[]
  subLangs: string[]
  sizeBytes: number | null
  container: string
  runtimeMin: number | null
}

/** Resolve a Jellyfin Series id for a catalog row. Prefer portal (mal_id / title),
 * then fall back to a Jellyfin library search — needed when the show is in the
 * media library but not (yet) in the Public collection / portal cache. */
export async function resolveJfSeriesId(series: {
  mal_id?: number | null
  title: string
  title_english?: string | null
  title_japanese?: string | null
}): Promise<string | null> {
  const jfSeriesId = resolvePortalSeriesId(series, getAllPortalItems())
  if (jfSeriesId) return jfSeriesId

  // Not on the public portal — search the full Jellyfin library by distinctive
  // title tokens (same idea as sink.jellyfin-collection's findJfItemByName).
  const variantTokens = variantTokensForSeries(series)
  const wanted = variantTokens.flat()
  const searchTerm = [...wanted].sort((a, b) => b.length - a.length)[0]
  if (!searchTerm) return null
  try {
    const res = await jfJson<{ Items?: JfItem[] }>('/Items', {
      Recursive: 'true',
      IncludeItemTypes: 'Series',
      SearchTerm: searchTerm,
      Fields: 'ChildCount',
      Limit: 25,
    })
    let best: { id: string; score: number } | null = null
    for (const it of res.Items ?? []) {
      // A same-named empty duplicate (an unused library folder) has no episodes to show.
      if (it.ChildCount === 0) continue
      const s = bestOverlap(it.Name ?? '', variantTokens)
      if (!best || s > best.score) best = { id: it.Id, score: s }
    }
    return best && best.score >= 0.5 ? best.id : null
  } catch {
    return null
  }
}

/**
 * The one library file behind a movies-section row, as a single-entry list.
 *
 * A film is not a series: `/Shows/{id}/Episodes` returns nothing for one, so the
 * TV path below reported "no library files" for every imported movie — the
 * manage page sat on "Library: None yet" with the file plainly on disk. Look up
 * the Movie item directly instead, preferring the year to separate remakes.
 */
async function getMovieLibraryMedia(series: {
  title: string
  title_english?: string | null
  year?: number | null
}): Promise<JfItem[]> {
  const terms = [series.title_english, series.title].filter((t): t is string => !!t && !!t.trim())
  for (const term of terms) {
    try {
      const r = await jfJson<{ Items?: JfItem[] }>('/Items', {
        Recursive: 'true',
        IncludeItemTypes: 'Movie',
        SearchTerm: term,
        Fields: 'MediaStreams,MediaSources',
        Limit: '25',
      })
      const items = r.Items ?? []
      if (items.length === 0) continue
      // A year match is the strongest signal we have; fall back to the single
      // hit rather than guessing between several same-named films.
      const byYear = series.year != null ? items.filter((it) => it.ProductionYear === series.year) : []
      if (byYear.length > 0) return [byYear[0]]
      if (items.length === 1) return items
    } catch {
      /* try the next title variant */
    }
  }
  return []
}

/** Media facts for every library file behind a catalog row, for the manage page.
 * TV/anime list their Jellyfin episodes; a movie resolves to its single file. */
export async function getSeriesLibraryMedia(seriesId: number): Promise<EpisodeMedia[]> {
  if (!jellyfinConfigured()) return []
  const series = getSeriesById(seriesId)
  if (!series) return []

  let episodes: JfItem[] = []
  if (series.section === 'movies') {
    episodes = await getMovieLibraryMedia(series)
    if (episodes.length === 0) return []
  } else {
    const jfSeriesId = await resolveJfSeriesId(series)
    if (!jfSeriesId) return []

    try {
      const r = await jfJson<{ Items?: JfItem[] }>(`/Shows/${jfSeriesId}/Episodes`, {
        Fields: 'MediaStreams,MediaSources',
      })
      episodes = r.Items ?? []
    } catch {
      return []
    }
  }

  // Multi-season franchise: a cour catalog row (tvdb_season set) only wants that
  // season's episodes — IndexNumber alone collides across seasons (S1E1 vs S4E1).
  const season = series.tvdb_season
  if (season != null) {
    episodes = episodes.filter((ep) => ep.ParentIndexNumber === season)
  }

  const out: EpisodeMedia[] = episodes.map((ep) => {
    const source = ep.MediaSources?.[0]
    const streams: JfMediaStream[] = ep.MediaStreams || source?.MediaStreams || []
    const video = streams.find((s) => s.Type === 'Video')
    const audio = streams
      .filter((s) => s.Type === 'Audio')
      .map((s) => ({
        lang: (s.Language || '').toLowerCase(),
        label: langLabel(s.Language),
        codec: (s.Codec || '').toUpperCase(),
        channels: chLabel(s.Channels),
        def: !!s.IsDefault,
      }))
    const subLangs = [
      ...new Set(
        streams
          .filter((s) => s.Type === 'Subtitle')
          .map((s) => langLabel(s.Language))
          .filter(Boolean),
      ),
    ]
    return {
      id: ep.Id,
      episode: ep.IndexNumber ?? null,
      season: series.section === 'tv' ? (ep.ParentIndexNumber ?? null) : null,
      resolution: resLabel(video?.Height, video?.Width),
      videoCodec: (video?.Codec || '').toUpperCase(),
      audio,
      subLangs,
      sizeBytes: source?.Size ?? null,
      container: (source?.Container || '').toUpperCase(),
      runtimeMin: ep.RunTimeTicks ? Math.round(ep.RunTimeTicks / 600000000) : null,
    }
  })
  out.sort((a, b) => (a.episode ?? 1e9) - (b.episode ?? 1e9))
  return out
}
