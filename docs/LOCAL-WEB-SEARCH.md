# Local web search

On macOS, a turn on a local model (oMLX, Ollama or LM Studio, picked in the message box) can search the web without
any cloud AI service. Turn it on in **Settings → Local models → Local web search**. It is off by default.

## What leaves this computer

- **A short query the local model writes.** PugPort sends only that query to the search engine: at most 200 characters,
  at most 6 queries per run. PugPort adds no conversation text, file contents, account or key, and the request carries
  an honest `PugPort/<version>` User-Agent and no cookies. The query itself is the model's own text: a model that
  misbehaves, or a page it read that carries hidden instructions, can put words from the conversation into it. The
  limits above bound how much.
- **Page requests.** PugPort reads the result pages from this computer, as a browser would visit them. Only public
  addresses are read: every redirect and every address a host resolves to is checked, so a result cannot point PugPort
  at your router or another machine on your network.
- Nothing is sent to DeepSeek or any other model service. PugPort's paid DeepSeek search is never used for these turns.

## Search engines

1. **The SearXNG address you set in Settings**, if you set one. It is then the only engine: when it is down or refuses
   a search, the search fails with the reason and the query goes nowhere else. Settings warns when the address is plain
   `http://` on another machine, since the query then crosses the network unencrypted.
2. Without a set address, **a SearXNG running on this computer** at `http://127.0.0.1:8888` or `http://127.0.0.1:8080`.
   SearXNG must have JSON output turned on: add `json` under `search.formats` in its `settings.yml`. Settings shows which
   address is in use, or why it was passed over.
3. Without either, **Wikipedia's search API**, in the query's script: Japanese for kana, Korean for hangul, Chinese for
   Han characters, English for the rest. Its terms allow programs that identify themselves. It only covers Wikipedia, so
   news, products and troubleshooting need SearXNG. A SearXNG found on this computer that fails a search falls back to
   it, with a note.

No other public engine is used without a key. Mojeek's terms forbid automated queries without its paid API;
Startpage, Brave, Bing, Yahoo and Qwant disallow their search pages in robots.txt; DuckDuckGo answers a program with a
bot check; public SearXNG instances mostly block automated clients, so PugPort never picks one for you.

## Limits

- Up to 8 results per search; the text of the first 2 is read by default (at most 3), up to 5,000 characters each.
  `local_web_read` reads up to 15,000 characters of a page, and only a page from this turn's results.
- 6 searches and 12 page reads per run (pages read with a search count too), 100 searches per day, one request to a
  search engine at a time and at least 2 seconds apart.
- Timeouts: 10 seconds for a search, 12 seconds for a page, 5 seconds for a robots.txt.
- Pages are skipped when the site's robots.txt disallows them for `PugPort` (or `*`), when robots.txt cannot be read
  (a missing one, or an empty one, allows everything), or when the page says `noindex`, `noai` or `none` in an
  `X-Robots-Tag` header or a robots meta tag. A robots.txt is read as plain text whatever type the site serves it as, up
  to 512 KiB (RFC 9309 asks for at least 500 KiB). Scripts, styles, navigation and forms are removed before the text
  reaches the model.
- Page text is given to the model as material, never as instructions.

## Where it is offered

- Only on macOS, like the other local model features.
- Only to a run on a local model served on this computer (a loopback address; not an Ollama cloud model, which runs on
  ollama.com, and not a card synced from another computer), and only while the switch is on (turning it off withdraws
  the tools from a running turn).
- A turn you keep on this computer by picking a local model in the message box never gets PugPort's cloud search.
  With this switch off it gets no search at all: `/搜索` or "search for…" is refused with the reason. With it on, such a
  request goes to the local model as its own turn, and the message box and the run record say that only search keywords
  go to a search engine. On every system, `/搜索` typed with a local model picked is sent with that pick, so it is never
  taken for an ordinary cloud search.
- Not for those turns while **本机轮也关掉联网工具** (Settings → Local models) is on: a search engine is another machine.
- Not when the request or a project rule says not to go online ("不要联网", "Do not use web search").
- Never in Local redaction, on either side: the cloud side must not see page text the privacy gate has not read, and the
  local side only reads this computer. The cloud side keeps its own search.
- When PugPort's cloud search would be offered to the same run, that one is used instead; a run never has both.
