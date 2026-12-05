// services/webResearch.js - Secure HTTPS-only web research integration (Relay search + allowlisted public knowledge APIs)
const { runRelayWebSearch } = require('./codexRelay');

function stripHtml(text) {
  return String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

async function searchWikipedia(query) {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'search');
  url.searchParams.set('srsearch', query);
  url.searchParams.set('srlimit', '4');
  url.searchParams.set('format', 'json');
  url.searchParams.set('utf8', '1');

  const res = await fetch(url.toString(), {
    headers: { 'User-Agent': 'DARK-CHAT-AI/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  const items = Array.isArray(data?.query?.search) ? data.query.search : [];
  return items.map((item) => ({
    title: String(item.title || ''),
    snippet: stripHtml(item.snippet || ''),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(item.title || '').replace(/ /g, '_'))}`
  }));
}

async function searchDuckDuckGoInstant(query) {
  const url = new URL('https://api.duckduckgo.com/');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('no_html', '1');
  url.searchParams.set('skip_disambig', '1');

  const res = await fetch(url.toString(), {
    headers: { 'User-Agent': 'DARK-CHAT-AI/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  if (!data) return [];

  const results = [];
  if (data.AbstractText) {
    results.push({
      title: data.Heading || query,
      snippet: String(data.AbstractText).slice(0, 600),
      url: data.AbstractURL || ''
    });
  }
  if (Array.isArray(data.RelatedTopics)) {
    for (const topic of data.RelatedTopics) {
      if (results.length >= 4) break;
      if (topic?.Text && topic?.FirstURL) {
        results.push({
          title: String(topic.Text).split(' - ')[0].slice(0, 100),
          snippet: String(topic.Text).slice(0, 350),
          url: String(topic.FirstURL)
        });
      }
    }
  }
  return results;
}

async function performWebResearch({ query, model = 'gpt-6-sol' }) {
  const cleanQuery = String(query || '').trim().slice(0, 300);
  if (!cleanQuery) {
    return { ok: false, error: 'Search query is required' };
  }

  // 1. Prefer live Relay web_search when available
  try {
    const relayResult = await runRelayWebSearch({ query: cleanQuery, model });
    if (relayResult && relayResult.summary) {
      return {
        ok: true,
        query: cleanQuery,
        provider: relayResult.provider,
        summary: relayResult.summary,
        results: relayResult.citations || []
      };
    }
  } catch {
    // Fall back to allowlisted public knowledge endpoints below
  }

  // 2. Fallback: allowlisted HTTPS public search endpoints (zero SSRF risk)
  const [ddgSettled, wikiSettled] = await Promise.allSettled([
    searchDuckDuckGoInstant(cleanQuery),
    searchWikipedia(cleanQuery)
  ]);

  const ddg = ddgSettled.status === 'fulfilled' ? ddgSettled.value : [];
  const wiki = wikiSettled.status === 'fulfilled' ? wikiSettled.value : [];
  const merged = [...ddg, ...wiki].slice(0, 6);

  return {
    ok: merged.length > 0,
    query: cleanQuery,
    provider: 'public-web-index',
    summary: merged.length
      ? merged.map((r, i) => `[${i + 1}] ${r.title}: ${r.snippet} (${r.url})`).join('\n')
      : 'No public instant results found for this query.',
    results: merged
  };
}

module.exports = { performWebResearch };
