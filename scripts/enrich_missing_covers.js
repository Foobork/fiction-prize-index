const fs = require('fs');
const path = require('path');

const BOOKS_PATH = path.join(__dirname, '../data/books.json');
const NOMINATIONS_PATH = path.join(__dirname, '../data/nominations.json');
const REPORT_PATH = path.join(__dirname, '../scripts/missing_covers_enrichment_log.json');

const UA = 'FictionPrizeIndex/1.0 (https://github.com/Foobork/fiction-prize-index)';

function normalize(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function compact(s) {
  return normalize(s).replace(/\s+/g, '');
}

function stripSubtitle(title) {
  return (title || '').split(/[:—–]/)[0].trim();
}

function stripLeadingArticle(normTitle) {
  return normTitle.replace(/^(the|a|an|le|la|les|l|un|une)\s+/, '');
}

function getAuthorTokens(authorName) {
  const cleaned = (authorName || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/,.*$/, '')
    .trim();
  const parts = normalize(cleaned).split(/\s+/).filter(Boolean);
  // Ignore common suffixes
  const suffixes = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md']);
  while (parts.length > 1 && suffixes.has(parts[parts.length - 1])) {
    parts.pop();
  }
  const last = parts[parts.length - 1] || '';
  const first = parts.length > 1 ? parts[0] : '';
  return { first, last, parts };
}

function authorMatches(bookAuthor, candidateAuthors) {
  const { first, last } = getAuthorTokens(bookAuthor);
  if (!last || last.length < 2) return false;
  const candList = Array.isArray(candidateAuthors) ? candidateAuthors : [candidateAuthors];
  for (const cand of candList) {
    if (!cand) continue;
    const normCand = normalize(cand);
    const words = normCand.split(/\s+/);
    // Exact word match on last name (or compact substring for hyphenated/compound last names)
    const lastHit = words.includes(last) || (last.length >= 4 && compact(cand).includes(last));
    if (!lastHit) continue;
    // If first name is substantial, ensure it's not a completely different author when full name is present
    if (first && first.length >= 3 && words.length >= 2) {
      const firstInitial = first[0];
      const hasFirstMatch =
        words.some(w => w === first || w.startsWith(first.slice(0, 3)) || first.startsWith(w)) ||
        words.some(w => w.length === 1 && w === firstInitial);
      if (hasFirstMatch) return true;
      // Still allow if bookAuthor is a pen name/honorific like "Lord Ponsonby"
      if (['lord', 'sir', 'lady', 'dr', 'prof'].includes(first)) return true;
      continue;
    }
    return true;
  }
  return false;
}

const BAD_TITLE_RE = /\b(summary|study guide|reading guide|bookclub|book club|trivia|workbook|cliffnotes|cliffsnotes|sparknotes|litguide|companion|analysis of|super summary|supersummary|bright summaries|bookrags)\b/i;

function titleMatches(bookTitle, candTitle) {
  if (!bookTitle || !candTitle) return false;
  if (BAD_TITLE_RE.test(candTitle) && !BAD_TITLE_RE.test(bookTitle)) return false;

  const btFull = normalize(bookTitle);
  const btShort = normalize(stripSubtitle(bookTitle));
  const btNoArt = stripLeadingArticle(btShort);

  const ctFull = normalize(candTitle);
  const ctShort = normalize(stripSubtitle(candTitle));
  const ctNoArt = stripLeadingArticle(ctShort);

  if (!btShort || !ctShort) return false;

  // Exact match (full, short, or without leading article)
  if (btFull === ctFull || btShort === ctShort || btNoArt === ctNoArt) return true;
  if (compact(btFull) === compact(ctFull) || compact(btShort) === compact(ctShort)) return true;

  // For short titles (< 6 chars), require exact match to avoid false positives
  if (btNoArt.length < 6 || ctNoArt.length < 6) {
    return btNoArt === ctNoArt;
  }

  // Substring match where one is a clear prefix/superstring (e.g. subtitle included without colon)
  if (ctFull.startsWith(btShort + ' ') || btFull.startsWith(ctShort + ' ')) return true;
  if (ctNoArt.startsWith(btNoArt + ' ') || btNoArt.startsWith(ctNoArt + ' ')) return true;

  // High word overlap for longer titles (>= 3 words)
  const bWords = btNoArt.split(/\s+/).filter(w => w.length > 2);
  const cWords = ctNoArt.split(/\s+/).filter(w => w.length > 2);
  if (bWords.length >= 3 && cWords.length >= 3) {
    const cSet = new Set(cWords);
    const common = bWords.filter(w => cSet.has(w)).length;
    if (common / Math.max(bWords.length, cWords.length) >= 0.75) return true;
  }

  return false;
}

async function fetchJson(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept': 'application/json' }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyImageUrl(url, timeoutMs = 10000) {
  if (!url || !url.startsWith('http')) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': UA }
    });
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('image/')) return false;
    const buf = await res.arrayBuffer();
    // Filter out tiny 1x1 pixels or broken placeholders (< 2KB)
    if (buf.byteLength < 2000) return false;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function isbn10to13(isbn10) {
  const clean = (isbn10 || '').replace(/[^0-9X]/gi, '');
  if (clean.length !== 10) return null;
  const core = '978' + clean.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += parseInt(core[i], 10) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return core + check;
}

// ---------------------------------------------------------------------------
// Source 1: OpenLibrary Deep Lookup (existing key, editions, ISBN, broad q)
// ---------------------------------------------------------------------------
async function findOnOpenLibrary(book) {
  // 1a. Existing isbn13
  if (book.isbn13) {
    const url = `https://covers.openlibrary.org/b/isbn/${book.isbn13}-L.jpg?default=false`;
    if (await verifyImageUrl(url)) {
      return { coverImage: url, source: 'OpenLibrary-ISBN' };
    }
  }

  // Helper to check a work key's covers + editions
  async function checkWorkKey(workKey) {
    if (!workKey || !workKey.startsWith('/works/')) return null;
    const work = await fetchJson(`https://openlibrary.org${workKey}.json`);
    if (work && Array.isArray(work.covers)) {
      for (const cid of work.covers) {
        if (typeof cid === 'number' && cid > 0) {
          const url = `https://covers.openlibrary.org/b/id/${cid}-L.jpg?default=false`;
          if (await verifyImageUrl(url)) {
            return { coverImage: url, openLibraryKey: workKey, source: 'OpenLibrary-Work' };
          }
        }
      }
    }
    const eds = await fetchJson(`https://openlibrary.org${workKey}/editions.json?limit=25`);
    if (eds && Array.isArray(eds.entries)) {
      let foundIsbn = null;
      for (const ed of eds.entries) {
        if (!foundIsbn) {
          if (Array.isArray(ed.isbn_13) && ed.isbn_13[0]) foundIsbn = ed.isbn_13[0].replace(/[^0-9]/g, '');
          else if (Array.isArray(ed.isbn_10) && ed.isbn_10[0]) foundIsbn = isbn10to13(ed.isbn_10[0]);
        }
        if (Array.isArray(ed.covers)) {
          for (const cid of ed.covers) {
            if (typeof cid === 'number' && cid > 0) {
              const url = `https://covers.openlibrary.org/b/id/${cid}-L.jpg?default=false`;
              if (await verifyImageUrl(url)) {
                return { coverImage: url, isbn13: foundIsbn, openLibraryKey: workKey, source: 'OpenLibrary-Edition' };
              }
            }
          }
        }
      }
      if (foundIsbn) {
        const url = `https://covers.openlibrary.org/b/isbn/${foundIsbn}-L.jpg?default=false`;
        if (await verifyImageUrl(url)) {
          return { coverImage: url, isbn13: foundIsbn, openLibraryKey: workKey, source: 'OpenLibrary-EditionISBN' };
        }
      }
    }
    return null;
  }

  // 1b. Existing openLibraryKey
  if (book.openLibraryKey) {
    const res = await checkWorkKey(book.openLibraryKey);
    if (res) return res;
  }

  // 1c. Broad OpenLibrary search
  const shortTitle = stripSubtitle(book.title);
  const { last } = getAuthorTokens(book.authorName);
  const qUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(shortTitle + ' ' + last)}&fields=title,author_name,cover_i,isbn,key,number_of_pages_median&limit=8`;
  const data = await fetchJson(qUrl);
  if (data && Array.isArray(data.docs)) {
    for (const doc of data.docs) {
      if (!titleMatches(book.title, doc.title)) continue;
      if (!authorMatches(book.authorName, doc.author_name || [])) continue;

      let isbn13 = null;
      if (Array.isArray(doc.isbn) && doc.isbn.length > 0) {
        const i13 = doc.isbn.find(i => /^(978|979)/.test(i.replace(/[^0-9]/g, '')));
        if (i13) isbn13 = i13.replace(/[^0-9]/g, '');
        else isbn13 = isbn10to13(doc.isbn[0]);
      }

      if (doc.cover_i) {
        const url = `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg?default=false`;
        if (await verifyImageUrl(url)) {
          return {
            coverImage: url,
            isbn13,
            openLibraryKey: doc.key,
            pageCount: doc.number_of_pages_median,
            source: 'OpenLibrary-Search'
          };
        }
      }

      if (doc.key && doc.key !== book.openLibraryKey) {
        const edRes = await checkWorkKey(doc.key);
        if (edRes) {
          return {
            ...edRes,
            isbn13: edRes.isbn13 || isbn13,
            pageCount: doc.number_of_pages_median
          };
        }
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Source 2: Apple Books (iTunes Search API) Multi-Storefront
// ---------------------------------------------------------------------------
async function findOnAppleBooks(book, storefronts) {
  const shortTitle = stripSubtitle(book.title);
  const { last } = getAuthorTokens(book.authorName);
  const query = `${shortTitle} ${last}`;

  for (const country of storefronts) {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=ebook&limit=8&country=${country}`;
    const data = await fetchJson(url);
    if (!data || !Array.isArray(data.results)) continue;

    for (const item of data.results) {
      if (!item.artworkUrl100) continue;
      if (!titleMatches(book.title, item.trackName)) continue;
      if (!authorMatches(book.authorName, item.artistName)) continue;

      const hiRes = item.artworkUrl100.replace(/100x100bb\.(jpg|png|webp)$/i, '600x600bb.$1');
      if (await verifyImageUrl(hiRes)) {
        return {
          coverImage: hiRes,
          source: `AppleBooks-${country.toUpperCase()}`
        };
      }
    }
    await new Promise(r => setTimeout(r, 80));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Source 3: Wikipedia Infobox Book Cover (en + fr)
// ---------------------------------------------------------------------------
async function findOnWikipedia(book, langs = ['en']) {
  const shortTitle = stripSubtitle(book.title);
  const { last } = getAuthorTokens(book.authorName);

  for (const lang of langs) {
    const searchQuery = `"${shortTitle}" ${last}`;
    const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchQuery)}&format=json&srlimit=5`;
    const sData = await fetchJson(searchUrl);
    const results = sData?.query?.search || [];

    for (const r of results) {
      // Strip disambiguation suffix like " (novel)", " (book)", " (roman)"
      const pageBaseTitle = r.title.replace(/\s*\([^)]*\)\s*$/, '').trim();
      if (!titleMatches(book.title, pageBaseTitle)) continue;

      // Fetch lead section wikitext to confirm Infobox book / Infobox Livre and extract cover filename
      const revUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(r.title)}&prop=revisions&rvprop=content&rvsection=0&format=json&redirects=1`;
      const rData = await fetchJson(revUrl);
      const pages = rData?.query?.pages;
      if (!pages) continue;
      const page = Object.values(pages)[0];
      const wikitext = page?.revisions?.[0]?.['*'] || '';
      if (!wikitext) continue;

      // Must be a book/novel/biography infobox and mention author last name
      const isBookInfobox = /\{\{\s*Infobox\s+(book|novel|short story|novella|livre|ouvrage)/i.test(wikitext);
      if (!isBookInfobox) continue;
      if (!normalize(wikitext).includes(last)) continue;

      // Extract | image = ...
      const imgMatch = wikitext.match(/\|\s*image\s*=\s*([^\n|{}]+)/i);
      if (!imgMatch) continue;
      let filename = imgMatch[1]
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\[\[(?:File|Image):([^|\]]+).*?\]\]/i, '$1')
        .replace(/^(?:File|Image):/i, '')
        .trim();
      if (!filename || /\.svg$/i.test(filename)) continue;

      // Resolve actual image URL via imageinfo API
      const infoUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent('File:' + filename)}&prop=imageinfo&iiprop=url|size&iiurlwidth=500&format=json`;
      const iData = await fetchJson(infoUrl);
      const iPages = iData?.query?.pages;
      if (!iPages) continue;
      const iPage = Object.values(iPages)[0];
      const ii = iPage?.imageinfo?.[0];
      const imgUrl = ii?.thumburl || ii?.url;
      if (imgUrl && await verifyImageUrl(imgUrl)) {
        return {
          coverImage: imgUrl,
          source: `Wikipedia-${lang.toUpperCase()}`
        };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Source 4: Goodreads Auto-Complete JSON (high-res cover art)
// ---------------------------------------------------------------------------
async function findOnGoodreads(book) {
  const shortTitle = stripSubtitle(book.title);
  const { last } = getAuthorTokens(book.authorName);
  const queries = [
    `${shortTitle} ${last}`,
    shortTitle
  ];

  for (const q of queries) {
    const url = `https://www.goodreads.com/book/auto_complete?format=json&q=${encodeURIComponent(q)}`;
    const items = await fetchJson(url);
    if (!Array.isArray(items)) continue;

    for (const item of items) {
      if (!item.imageUrl || item.imageUrl.includes('nophoto')) continue;
      const candTitle = item.bookTitleBare || item.title || '';
      const candAuthor = item.author?.name || '';
      if (!titleMatches(book.title, candTitle)) continue;
      if (!authorMatches(book.authorName, candAuthor)) continue;

      // Upgrade thumbnail URL (e.g. ._SX50_.jpg or ._SY75_.jpg) to full-resolution cover
      const fullRes = item.imageUrl.replace(/\._S[XY]\d+_(?=\.(?:jpg|jpeg|png|webp)$)/i, '');
      if (await verifyImageUrl(fullRes)) {
        return {
          coverImage: fullRes,
          pageCount: typeof item.numPages === 'number' && item.numPages > 0 ? item.numPages : undefined,
          source: 'Goodreads'
        };
      }
    }
    await new Promise(r => setTimeout(r, 120));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Source 5: Internet Archive (great for older 1900s-2000s editions)
// ---------------------------------------------------------------------------
async function findOnInternetArchive(book) {
  const shortTitle = stripSubtitle(book.title).replace(/["()]/g, ' ').trim();
  const { last } = getAuthorTokens(book.authorName);
  if (!shortTitle || !last) return null;

  const q = `title:(${shortTitle}) AND creator:(${last}) AND mediatype:texts`;
  const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier,title,creator&rows=6&output=json`;
  const data = await fetchJson(url);
  const docs = data?.response?.docs || [];

  for (const doc of docs) {
    if (!doc.identifier) continue;
    const candTitle = Array.isArray(doc.title) ? doc.title[0] : doc.title;
    const candCreators = Array.isArray(doc.creator) ? doc.creator : [doc.creator];
    if (!titleMatches(book.title, candTitle)) continue;
    if (!authorMatches(book.authorName, candCreators)) continue;

    const imgUrl = `https://archive.org/services/img/${doc.identifier}`;
    if (await verifyImageUrl(imgUrl)) {
      return {
        coverImage: imgUrl,
        source: 'InternetArchive'
      };
    }
  }
  return null;
}

function getStorefrontsForBook(prizeIds) {
  const order = [];
  const add = (c) => { if (!order.includes(c)) order.push(c); };

  if (prizeIds.has('miles-franklin-award')) { add('au'); add('gb'); add('us'); }
  if (prizeIds.has('giller-prize')) { add('ca'); add('us'); add('gb'); }
  if (prizeIds.has('prix-goncourt')) { add('fr'); add('us'); }
  if (prizeIds.has('james-tait-black-fiction') || prizeIds.has('james-tait-black-biography') || prizeIds.has('james-tait-black-drama') || prizeIds.has('goldsmiths-prize')) {
    add('gb'); add('us');
  }
  add('us');
  add('gb');
  add('au');
  add('ca');
  return order.slice(0, 3);
}

async function run() {
  const pass2Only = process.argv.includes('--pass2');
  const books = JSON.parse(fs.readFileSync(BOOKS_PATH, 'utf8'));
  const nominations = JSON.parse(fs.readFileSync(NOMINATIONS_PATH, 'utf8'));

  const bookPrizes = new Map();
  for (const n of nominations) {
    if (!bookPrizes.has(n.bookId)) bookPrizes.set(n.bookId, new Set());
    bookPrizes.get(n.bookId).add(n.prizeId);
  }

  const targets = books.filter(b => !b.coverImage || !b.coverImage.trim());
  console.log(`Starting ${pass2Only ? 'Pass 2 (Goodreads + Internet Archive)' : 'full multi-source'} cover enrichment for ${targets.length} books...`);

  const stats = {};
  const addedLog = [];
  let foundCount = 0;
  let processed = 0;
  let idx = 0;

  async function worker() {
    while (idx < targets.length) {
      const i = idx++;
      const book = targets[i];
      const pSet = bookPrizes.get(book.id) || new Set();
      let result = null;

      try {
        if (!pass2Only) {
          // 1. OpenLibrary deep lookup
          result = await findOnOpenLibrary(book);

          // 2. Apple Books multi-storefront
          if (!result) {
            const storefronts = getStorefrontsForBook(pSet);
            result = await findOnAppleBooks(book, storefronts);
          }

          // 3. Wikipedia Infobox book cover
          if (!result) {
            const langs = pSet.has('prix-goncourt') ? ['fr', 'en'] : ['en'];
            result = await findOnWikipedia(book, langs);
          }
        }

        // 4. Goodreads auto_complete
        if (!result) {
          result = await findOnGoodreads(book);
        }

        // 5. Internet Archive
        if (!result) {
          result = await findOnInternetArchive(book);
        }

        if (result && result.coverImage) {
          book.coverImage = result.coverImage;
          if (!book.isbn13 && result.isbn13) book.isbn13 = result.isbn13;
          if (!book.openLibraryKey && result.openLibraryKey) book.openLibraryKey = result.openLibraryKey;
          if (!book.pageCount && result.pageCount) book.pageCount = result.pageCount;

          foundCount++;
          stats[result.source] = (stats[result.source] || 0) + 1;
          addedLog.push({
            id: book.id,
            title: book.title,
            authorName: book.authorName,
            year: book.publicationYear,
            source: result.source,
            coverImage: result.coverImage
          });
        }
      } catch (err) {
        // continue
      }

      processed++;
      if (processed % 25 === 0 || processed === targets.length) {
        console.log(`Progress: ${processed}/${targets.length} | Found: ${foundCount} | Sources: ${JSON.stringify(stats)}`);
        fs.writeFileSync(BOOKS_PATH, JSON.stringify(books, null, 2) + '\n');
      }
      await new Promise(r => setTimeout(r, 150));
    }
  }

  const workers = Array.from({ length: 3 }, () => worker());
  await Promise.all(workers);

  fs.writeFileSync(BOOKS_PATH, JSON.stringify(books, null, 2) + '\n');
  fs.writeFileSync(REPORT_PATH, JSON.stringify({ totalTargets: targets.length, foundCount, stats, addedLog }, null, 2) + '\n');

  const remaining = books.filter(b => !b.coverImage || !b.coverImage.trim()).length;
  console.log('\n========================================');
  console.log(`ENRICHMENT COMPLETE`);
  console.log(`New covers added: ${foundCount}`);
  console.log(`Remaining missing: ${remaining} / ${books.length} (${((1 - remaining / books.length) * 100).toFixed(2)}% coverage)`);
  console.log(`By source:`, stats);
  console.log('========================================');
}

run();
