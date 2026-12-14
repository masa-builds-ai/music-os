const ORIGIN = "https://masa-builds-ai.github.io";

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const nextRequest = { apple: 0, mb: 0 };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers
  });
}

function normalize(s) {
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .trim();
}

function matches(name, query) {
  const n = normalize(name);
  const q = normalize(query);
  if (n.includes(q)) return true;

  const words = n.split(/\s+/);
  let i = 0;

  return q.split(/\s+/).every(part => {
    while (i < words.length) {
      if (words[i++].startsWith(part)) return true;
    }
    return false;
  });
}

async function requestJSON(url, provider) {
  const now = Date.now();
  const start = Math.max(now, nextRequest[provider]);

  if (start - now > 4000) {
    throw new Error("Rate limit");
  }

  nextRequest[provider] =
    start + (provider === "apple" ? 3100 : 1200);

  if (start > now) {
    await new Promise(r => setTimeout(r, start - now));
  }

  const response = await fetch(url, {
    headers: {
      "Accept": "application/json",
      "User-Agent":
        "MusicOS/1.0 (https://github.com/masa-builds-ai/music-os)"
    },
    signal: AbortSignal.timeout(7000)
  });

  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }

  const data = await response.json();

  if (data.error) {
    throw new Error(String(data.error));
  }

  return data;
}

async function apple(q, kind, artist) {
  const entity = {
    artist: "musicArtist",
    track: "song",
    album: "album"
  }[kind];

  const params = new URLSearchParams({
    term: kind === "artist"
      ? q
      : [artist, q].filter(Boolean).join(" "),
    country: "JP",
    media: "music",
    entity,
    limit: "25"
  });

  if (kind === "artist") {
    params.set("attribute", "artistTerm");
  }

  const data = await requestJSON(
    "https://itunes.apple.com/search?" + params,
    "apple"
  );

  if (!Array.isArray(data.results)) {
    throw new Error("Invalid Apple response");
  }

  return data.results.map(r => ({
    name: kind === "artist"
      ? r.artistName
      : kind === "album"
        ? r.collectionName
        : r.trackName,
    artist: r.artistName || "",
    artistId: String(r.artistId || ""),
    album: kind === "artist"
      ? ""
      : r.collectionName || "",
    genre: r.primaryGenreName || "",
    url: kind === "artist"
      ? r.artistLinkUrl || r.artistViewUrl ||
        (r.artistId
          ? "https://music.apple.com/jp/artist/" + r.artistId
          : "")
      : kind === "album"
        ? r.collectionViewUrl || ""
        : r.trackViewUrl || "",
    provider: "Apple Music"
  })).filter(r =>
    r.name && r.artist &&
    (kind !== "artist" || matches(r.name, q))
  );
}

function quote(s) {
  return '"' + s.replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"') + '"';
}

function prefixQuery(field, value) {
  const words = value.split(/\s+/).map(word =>
    field + ":" +
    word.replace(/([+\-!(){}\[\]^"~*?:\\\/&|])/g, "\\$1")
    + "*"
  );

  return "(" + field + ":" + quote(value) +
    " OR (" + words.join(" AND ") + "))";
}

async function musicbrainz(q, kind, artist) {
  const entity = {
    artist: "artist",
    track: "recording",
    album: "release-group"
  }[kind];

  const field = kind === "album"
    ? "releasegroup"
    : entity;

  let query = prefixQuery(field, q);

  if (kind !== "artist" && artist) {
    query += " AND artist:" + quote(artist);
  }

  const params = new URLSearchParams({
    query,
    fmt: "json",
    limit: "25"
  });

  const data = await requestJSON(
    "https://musicbrainz.org/ws/2/" +
    entity + "/?" + params,
    "mb"
  );

  if (kind === "artist") {
    if (!Array.isArray(data.artists)) {
      throw new Error("Invalid MusicBrainz response");
    }

    return data.artists.map(r => ({
      name: r.name,
      artist: r.name,
      artistId: "mb:" + r.id,
      album: "",
      genre: r.tags?.[0]?.name || "",
      detail: r.disambiguation || "",
      url: "https://musicbrainz.org/artist/" + r.id,
      provider: "MusicBrainz"
    })).filter(r => r.name && matches(r.name, q));
  }

  const rows = kind === "album"
    ? data["release-groups"]
    : data.recordings;

  if (!Array.isArray(rows)) {
    throw new Error("Invalid MusicBrainz response");
  }

  return rows.map(r => {
    const credits = r["artist-credit"] || [];
    const id = credits[0]?.artist?.id;

    return {
      name: r.title,
      artist: credits.map(c =>
        (c.name || c.artist?.name || "") +
        (c.joinphrase || "")
      ).join("").trim() || artist,
      artistId: id ? "mb:" + id : "",
      album: kind === "album"
        ? r.title
        : r.releases?.[0]?.title || "",
      genre: r.tags?.[0]?.name || "",
      url: "https://musicbrainz.org/" + entity + "/" + r.id,
      provider: "MusicBrainz"
    };
  }).filter(r => r.name && r.artist);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");

    if (origin && origin !== ORIGIN) {
      return json({ error: "Forbidden origin" }, 403);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers
      });
    }

    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405);
    }

    const url = new URL(request.url);
    const q = (url.searchParams.get("q") || "miaw").trim();
    const kind = url.searchParams.get("kind") || "artist";
    const artist = (url.searchParams.get("artist") || "").trim();

    if (
      q.length < 2 || q.length > 150 ||
      artist.length > 150 ||
      !["artist", "track", "album"].includes(kind)
    ) {
      return json({ error: "Invalid search" }, 400);
    }

    const cacheURL = new URL("/search", url.origin);

    cacheURL.search = new URLSearchParams({
      q: normalize(q),
      kind,
      artist: normalize(artist)
    }).toString();

    const cacheKey = new Request(cacheURL.toString());
    const cache = caches.default;
    const cached = await cache.match(cacheKey);

    if (cached) return cached;

    let results = [];
    const errors = {};
    let succeeded = 0;

    try {
      results = await apple(q, kind, artist);
      succeeded++;
    } catch (e) {
      errors.apple = e.message;
    }

    if (!results.length) {
      try {
        results = await musicbrainz(q, kind, artist);
        succeeded++;
      } catch (e) {
        errors.musicbrainz = e.message;
      }
    }

    results.sort((a, b) => {
      const score = r =>
        normalize(r.name) === normalize(q) ? 0 :
        normalize(r.name).startsWith(normalize(q)) ? 1 : 2;

      return score(a) - score(b);
    });

    const seen = new Set();

    results = results.filter(r => {
      const key = normalize(r.artist) + "|" + normalize(r.name);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 15);

    if (!results.length && succeeded < 2) {
      return json({
        results: [],
        errors,
        partial: succeeded > 0
      }, 502);
    }

    const response = new Response(JSON.stringify({
      results,
      errors
    }), {
      headers: {
        ...headers,
        "Cache-Control": "public, max-age=3600"
      }
    });

    ctx.waitUntil(
      cache.put(cacheKey, response.clone()).catch(() => {})
    );

    return response;
  }
};
