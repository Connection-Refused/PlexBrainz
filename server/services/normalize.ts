/**
 * Track and artist text normalization utilities for reliable matching
 * between ListenBrainz similar-recordings responses and local Plex music metadata.
 */

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^\p{L}\p{N}\s]+/gu;
const MULTI_SPACE_RE = /\s+/g;

/**
 * Parenthetical or bracketed release/edition tags commonly appended in Plex
 * or ListenBrainz metadata that shouldn't block a match when exact matching misses.
 */
const EDITION_TAG_RE =
  /\s*[\(\[]\s*(?:(?:feat\.?|ft\.?|featuring)\b[^)\]]*|(?:\d{4}\s*)?(?:remaster(?:ed)?|digital\s+remaster)(?:\s*\d{4})?[^)\]]*|(?:super\s+)?deluxe(?:\s+edition)?[^)\]]*|(?:expanded|anniversary|collector'?s|special|bonus)\s+(?:edition|version|track)[^)\]]*|bonus\s+track|radio\s+edit|single\s+version|album\s+version|original\s+(?:mix|version)|explicit|clean|mono|stereo)\s*[\)\]]/gi;

/**
 * Trailing hyphenated edition suffixes like "- 2011 Remaster" or "- Radio Edit".
 */
const HYPHEN_EDITION_RE =
  /\s*[-–—]\s*(?:(?:\d{4}\s*)?(?:remaster(?:ed)?|digital\s+remaster)(?:\s*\d{4})?.*|radio\s+edit|single\s+version|album\s+version|original\s+(?:mix|version)|deluxe.*|bonus\s+track|explicit|clean|mono|stereo)\s*$/i;

/**
 * Trailing unparenthesized featuring credits like "Song feat. Artist B".
 */
const TRAILING_FEAT_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i;

const LEADING_THE_RE = /^the\s+/i;

function foldBase(input: string): string {
  return input
    .normalize('NFKD')
    .replace(DIACRITICS_RE, '')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s*\+\s*/g, ' and ');
}

/**
 * Exact-intent normalization: folds case, diacritics, punctuation, and `&`/`+`,
 * while preserving meaningful qualifiers like "(Acoustic)" or "(Remix)".
 */
export function normalizeExact(input: string): string {
  return foldBase(input)
    .replace(/'/g, '')
    .replace(NON_ALNUM_RE, ' ')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
}

/**
 * Strips edition/remaster/featuring noise from a track title while keeping
 * readable formatting (useful as a fallback query string for ListenBrainz recording search).
 */
export function cleanTrackTitleForQuery(title: string): string {
  let cleaned = title.trim();
  let previous = '';
  while (cleaned !== previous) {
    previous = cleaned;
    cleaned = cleaned
      .replace(EDITION_TAG_RE, '')
      .replace(HYPHEN_EDITION_RE, '')
      .replace(TRAILING_FEAT_RE, '')
      .replace(MULTI_SPACE_RE, ' ')
      .trim();
  }
  return cleaned || title.trim();
}

/**
 * Loose title normalization: strips edition/remaster/featuring suffixes,
 * then applies exact normalization.
 */
export function normalizeLooseTitle(title: string): string {
  const cleaned = cleanTrackTitleForQuery(title);
  const loose = normalizeExact(cleaned);
  return loose || normalizeExact(title);
}

/**
 * Loose artist normalization: strips leading "The " and trailing "feat. ..."
 * credits, then applies exact normalization.
 */
export function normalizeLooseArtist(artist: string): string {
  const withoutFeat = artist.trim().replace(TRAILING_FEAT_RE, '').trim();
  const folded = normalizeExact(withoutFeat);
  const withoutThe = folded.replace(LEADING_THE_RE, '').trim();
  return withoutThe || folded;
}

/**
 * Canonical deduplication key for a track so standard + deluxe duplicates of
 * the same song are treated as the same song during playlist chaining.
 */
export function buildCanonicalTrackKey(artist: string, title: string): string {
  return `${normalizeLooseArtist(artist)}::${normalizeLooseTitle(title)}`;
}
