# Local web search

A turn on a local model (oMLX, Ollama or LM Studio, picked in the message box) can search the web without any cloud AI
service. Turn it on in **Settings → Local models → Local web search**. It is off by default.

## What leaves this computer

- **Search keywords.** The local model writes the query; PugPort sends only that query (at most 200 characters) to the
  search engine. No conversation text, file contents, account or key goes with it. The request carries an honest
  `PugPort/<version>` User-Agent and no cookies.
- **Page requests.** PugPort reads the result pages from this computer, as a browser would visit them. Only public
  addresses are read: every redirect and every address a host resolves to is checked, so a result cannot point PugPort
  at your router or another machine on your network.
- Nothing is sent to DeepSeek or any other model service. PugPort's paid DeepSeek search is never used for these turns.

## Search engines

1. **Your own SearXNG**, when one answers: the address you set in Settings, or one running on this computer at
   `http://127.0.0.1:8888` or `http://127.0.0.1:8080`. SearXNG must have JSON output turned on: add `json` under
   `search.formats` in its `settings.yml`. Settings shows which address is in use, or why yours was passed over.
2. **Wikipedia's search API** otherwise, in the query's script: Japanese for kana, Korean for hangul, Chinese for Han
   characters, English for the rest. Its terms allow programs that identify themselves. It only covers Wikipedia, so news,
   products and troubleshooting need SearXNG.

No other public engine is used without a key. Mojeek's terms forbid automated queries without its paid API;
Startpage, Brave, Bing, Yahoo and Qwant disallow their search pages in robots.txt; DuckDuckGo answers a program with a
bot check; public SearXNG instances mostly block automated clients, so PugPort never picks one for you.

## Limits

- Up to 8 results per search; the text of the first 2 is read by default (at most 3), up to 5,000 characters each.
  `local_web_read` reads up to 15,000 characters of a page, and only a page from this turn's results.
- 6 searches and 12 page reads per run, 100 searches per day, one request to a search engine at a time and at least
  2 seconds apart.
- Timeouts: 10 seconds for a search, 12 seconds for a page, 5 seconds for a robots.txt.
- Pages are skipped when the site's robots.txt disallows them for `PugPort` (or `*`), when robots.txt cannot be read
  (a missing one allows everything), or when the page says `noindex`, `noai` or `none` in an `X-Robots-Tag` header or a
  robots meta tag. Scripts, styles, navigation and forms are removed before the text reaches the model.
- Page text is given to the model as material, never as instructions.

## Where it is offered

- Only to a run on a local model card, and only while the switch is on (turning it off withdraws the tools from a
  running turn).
- A turn you keep on this computer by picking a local model in the message box never gets PugPort's cloud search.
  With this switch off it gets no search at all: `/搜索` or "search for…" is refused with the reason. With it on, such a
  request goes to the local model as its own turn, and the message box and the run record say that only search keywords
  go to a search engine.
- Not for those turns while **本机轮也关掉联网工具** (Settings → Local models) is on: a search engine is another machine.
- Not when the request or a project rule says not to go online ("不要联网", "Do not use web search").
- Never in Hybrid mode, on either side: the cloud side must not see page text the privacy gate has not read, and the
  local side only reads this computer. The cloud side keeps its own search.
- When PugPort's cloud search would be offered to the same run, that one is used instead; a run never has both.

The same code runs on macOS and Windows; on Windows, Ollama and LM Studio cards get it.
