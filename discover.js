// Suggestions from GDNA Arena in the Hassania feed. This is a written scoring rule, not a recommendation model:
// interest (topics and hashtags of what the person liked, saved or published) + popularity + freshness.
const TOPICS = {
  sport: ['hassania', 'sport', 'foot', 'match', 'joueur', 'club', 'but', 'entrainement', 'transfert'],
  music: ['musique', 'music', 'rap', 'concert', 'chanson'],
  cinema: ['cinema', 'film'],
  tech: ['tech', 'code', 'robot'],
  business: ['business', 'argent', 'commerce'],
};
const words = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/#?[\p{L}\p{N}_]+/gu) || [];
const hasTopic = (list, topic) => list.some((w) => TOPICS[topic].some((k) => w.replace('#', '').split('_').includes(k)));

/** How many suggestions this person gets: one at first, one more per 3 things they did here, never more than 3. */
export const allowance = (interactions) => Math.min(3, 1 + Math.floor(interactions / 3));

export function rank({ posts = [], events = [] }, texts, now = Date.now()) {
  const tags = new Set(texts.flatMap(words).filter((w) => w.startsWith('#')));
  const liked = texts.map(words);
  // the share of the person's own activity on that topic; this page's audience starts with sport
  const interest = (domain) => TOPICS[domain] ? (liked.filter((l) => hasTopic(l, domain)).length + (domain === 'sport' ? 1 : 0)) / (liked.length + 1) : 0;
  const shared = (text) => (words(text).some((w) => tags.has(w)) ? 1 : 0);
  const scored = [
    ...posts.filter((p) => p.mediaUrl || p.content).map((p) => ({
      kind: 'post', ...p,
      score: 2 * interest(p.domain) + shared(p.content) + Math.min(p.likes || 0, 50) / 50 + Math.max(0, 1 - (now - Date.parse(p.createdAt)) / (30 * 864e5)),
    })),
    ...events.map((e) => ({
      kind: 'event', ...e,
      score: 2 * interest(e.domain) + shared(e.title) + (e.impact || 0) / 200 + Math.max(0, 1 - (Date.parse(e.eventDate) - now) / (365 * 864e5)),
    })),
  ].sort((a, b) => b.score - a.score);
  // at most one event among them, so a calendar never takes over the feed
  let event = false;
  return scored.filter((x) => x.kind !== 'event' || (!event && (event = true)));
}
