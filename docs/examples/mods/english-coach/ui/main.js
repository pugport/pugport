// English Coach, an example PugPort v2 Mod (Apache-2.0).
// First half: EnglishCoachCore, pure DOM-free logic. Second half: the view, built with createElement/textContent only.

(function defineCore(root) {
const DEFAULT_EASE = 2.5, MIN_EASE = 1.3, MAX_INTERVAL = 180, GPT_LIVE_USD_PER_MIN = 0.05, DRAFT_MAX = 2000;
const RATINGS = ['forgot', 'fuzzy', 'remembered'];
const KINDS = ['word', 'phrase', 'mistake'];
const REGISTERS = ['casual', 'neutral', 'formal'];
const MODES = ['text', 'local', 'gpt-live'];
const DURATIONS = [3, 5, 10];
const TONES = {
	slack: 'a casual, friendly team-chat message', // Casual
	email: 'a polite, professional email', // Polite
	neutral: 'clear, neutral everyday English',
};
const scenario = (id, title, role, goal, opener) => ({ id, title, role, goal, opener });
const SCENARIOS = [
	scenario('standup', 'Standup progress update', 'a teammate running the daily standup',
		'Say what you finished, what is next and whether anything blocks you.',
		"Morning! Quick round. What did you get done yesterday, and what's next?"),
	scenario('pushback', 'Polite deadline pushback', 'a busy manager who wants a report by Friday',
		'Explain politely why the deadline is tight and offer a realistic alternative.',
		'Hey, quick one. Can we get the new report finished by Friday?'),
	scenario('clarify', 'Clarifying vague requirements', 'a colleague with a vague request',
		'Ask questions until the scope, priority and deadline are clear.',
		"Could you make the dashboard better? People say it's kind of confusing."),
	scenario('delay', 'Explaining an unexpected delay', 'a client waiting for an update',
		'Explain what happened, take responsibility and give a new time.',
		'Hi, I was expecting the files this morning. Is everything okay?'),
	scenario('smalltalk', 'Everyday small talk', 'a friendly coworker at the coffee machine',
		'Keep a light conversation going and ask questions back.', "Hey! How's your week going so far?"),
	scenario('story', 'Sharing a short story', 'a curious friend',
		'Tell a short story about something that happened recently, with a beginning, middle and end.',
		"You look like you've got a story. What happened?"),
];
const CUSTOM_SCENARIO = 'custom';

const pad2 = (n) => String(n).padStart(2, '0');
const round2 = (x) => Math.round(x * 100) / 100;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const str = (v) => typeof v === 'string';
const isObj = (v) => Boolean(v) && typeof v === 'object';

function dayOf(date) {
	const d = date instanceof Date ? date : new Date(date);
	if (Number.isNaN(d.getTime())) throw new RangeError('Invalid date');
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function addDays(day, n) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
	if (!m) throw new RangeError(`Invalid day: ${day}`);
	return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + Math.trunc(Number(n) || 0))).toISOString().slice(0, 10);
}
/** Ignores case, punctuation and smart quotes. */
const normalizeText = (text) => String(text ?? '').normalize('NFKC').toLowerCase()
	.replace(/['‘’‚‛′`´]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function editDistance(a, b) {
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		prev = cur;
	}
	return prev[b.length];
}
/** 'remembered' for an exact match, 'fuzzy' for a near miss, 'forgot' otherwise. */
function checkRecallAnswer(input, target) {
	const a = normalizeText(input).slice(0, 200), b = normalizeText(target).slice(0, 200);
	if (!a || !b) return 'forgot';
	if (a === b) return 'remembered';
	if (1 - editDistance(a, b) / Math.max(a.length, b.length) >= 0.75 || ` ${a} `.includes(` ${b} `)) return 'fuzzy';
	const want = b.split(' '), have = new Set(a.split(' '));
	return want.length >= 2 && want.filter((w) => have.has(w)).length / want.length >= 0.6 ? 'fuzzy' : 'forgot';
}

/** Simplified SM-2 with three ratings; returns a new card. */
function scheduleCard(card, rating, today) {
	if (!RATINGS.includes(rating)) throw new TypeError(`Unknown rating: ${rating}`);
	if (!isDay(today)) throw new RangeError(`Invalid day: ${today}`);
	const ease = Number.isFinite(card.ease) && card.ease > 0 ? card.ease : DEFAULT_EASE;
	const reps = count(card.reps), lapses = count(card.lapses);
	const interval = Number.isFinite(card.interval) && card.interval > 0 ? card.interval : 0;
	const next = { ...card, ease, reps: reps + 1, lapses, lastReviewedOn: today };
	if (rating === 'forgot') Object.assign(next, { interval: 1, reps: 0, lapses: lapses + 1, ease: Math.max(MIN_EASE, round2(ease - 0.2)) });
	else if (rating === 'fuzzy') {
		next.interval = clamp(Math.max(1, Math.round((interval || 1) * 1.2)), 1, MAX_INTERVAL);
		next.ease = Math.max(MIN_EASE, round2(ease - 0.15));
	} else next.interval = reps === 0 ? 1 : reps === 1 ? 3 : clamp(Math.round((interval || 1) * ease), 1, MAX_INTERVAL);
	next.dueOn = addDays(today, next.interval);
	return next;
}
const compareDue = (a, b) => byText(a.dueOn || '', b.dueOn || '') || count(b.lapses) - count(a.lapses) ||
	byText(String(a.createdAt || ''), String(b.createdAt || '')) || byText(String(a.id), String(b.id));
/** Never reviewed and never lapsed; a forgotten card (reps 0 after a lapse) is a review, not new. */
const isNewCard = (c) => !count(c.reps) && !c.lastReviewedOn && !count(c.lapses);
/** Due reviewed cards, then up to newLimit new ones; reviewLimit in total. */
function buildDailyQueue(cards, today, { reviewLimit = 20, newLimit = 5 } = {}) {
	const list = Array.from(cards ?? []).filter((c) => c && c.id);
	const due = list.filter((c) => !isNewCard(c) && c.dueOn && c.dueOn <= today).sort(compareDue);
	const fresh = list.filter((c) => isNewCard(c) && (!c.dueOn || c.dueOn <= today)).sort(compareDue);
	return [...due, ...fresh.slice(0, Math.max(0, newLimit))].slice(0, Math.max(0, reviewLimit));
}

const cleanText = (v, max) => (str(v) || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');
const cleanBlock = (v, max) => (str(v) ? v.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max) : '');
const cleanId = (v) => (str(v) && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : '');
function cleanList(value, maxItems, maxLength) {
	const out = [];
	for (const item of Array.isArray(value) ? value : str(value) ? value.split(/[,;\n]/) : []) {
		const text = cleanText(item, maxLength);
		if (text && !out.some((seen) => normalizeText(seen) === normalizeText(text))) out.push(text);
		if (out.length >= maxItems) break;
	}
	return out;
}
const makeId = () => (typeof root.crypto?.randomUUID === 'function'
	? root.crypto.randomUUID().replace(/-/g, '').slice(0, 16) : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);
function maskTerm(sentence, term) {
	const at = sentence && term ? sentence.toLowerCase().indexOf(term.toLowerCase()) : -1;
	return at < 0 ? '' : `${sentence.slice(0, at)}____${sentence.slice(at + term.length)}`;
}
function cardContent(input) {
	const term = cleanText(input.term, 80), example = cleanText(input.example, 240);
	return {
		kind: KINDS.includes(input.kind) ? input.kind : 'phrase', term, meaningZh: cleanText(input.meaningZh, 120),
		cloze: cleanText(input.cloze, 200) || maskTerm(example, term), example, collocations: cleanList(input.collocations, 4, 60),
		ipa: cleanText(input.ipa, 60), stress: cleanText(input.stress, 60), note: cleanText(input.note, 240),
		register: REGISTERS.includes(input.register) ? input.register : '',
	};
}
/** One card per storage key `card:<id>`, about 1 KiB. */
function createCard(input = {}, today) {
	const content = cardContent(input);
	if (!content.term) throw new TypeError('A card needs an expression');
	return {
		id: cleanId(input.id) || makeId(), ...content, createdAt: cleanText(input.createdAt, 40) || today,
		dueOn: today, interval: 0, ease: DEFAULT_EASE, reps: 0, lapses: 0, lastReviewedOn: null,
	};
}
function updateCard(card, input) {
	const content = cardContent({ ...card, ...input, cloze: input.cloze ?? '' });
	if (!content.term) throw new TypeError('A card needs an expression');
	return { ...card, ...content };
}
const cardKey = (id) => `card:${id}`;
function parseStoredCard(value, key) {
	const data = extractJson(value);
	const id = cleanId(str(key) && key.startsWith('card:') ? key.slice(5) : '') || cleanId(data?.id);
	if (!isObj(data) || Array.isArray(data) || !id || !cleanText(data.term, 80)) return null;
	return {
		id, ...cardContent(data), createdAt: cleanText(data.createdAt, 40), dueOn: isDay(data.dueOn) ? data.dueOn : '',
		interval: Number.isFinite(data.interval) && data.interval > 0 ? Math.min(data.interval, MAX_INTERVAL) : 0,
		ease: Number.isFinite(data.ease) && data.ease >= MIN_EASE ? data.ease : DEFAULT_EASE,
		reps: count(data.reps), lapses: count(data.lapses), lastReviewedOn: isDay(data.lastReviewedOn) ? data.lastReviewedOn : null,
	};
}
function filterCards(cards, { query = '', kind = 'all', due = 'all' } = {}, today = '') {
	const q = normalizeText(query);
	const dueOk = (c) => (due === 'due' ? Boolean(c.dueOn) && c.dueOn <= today : due === 'new' ? isNewCard(c) : true);
	const text = (c) => normalizeText([c.term, c.meaningZh, c.example, c.note, ...(c.collocations || [])].join(' '));
	return Array.from(cards ?? []).filter((c) => (kind === 'all' || c.kind === kind) && dueOk(c) && (!q || text(c).includes(q)))
		.sort((a, b) => byText(String(b.createdAt || ''), String(a.createdAt || '')) || byText(String(b.id), String(a.id)));
}

/** JSON in a model reply (fences and stray text stripped), or null. Never throws. */
function extractJson(raw) {
	if (isObj(raw)) return raw;
	if (!str(raw) || !raw.trim()) return null;
	const attempt = (text) => { try { const v = JSON.parse(text); return isObj(v) ? v : null; } catch { return null; } };
	const candidates = [];
	const fence = /```[a-zA-Z]*\s*([\s\S]*?)```/g;
	for (let m = fence.exec(raw); m; m = fence.exec(raw)) candidates.push(m[1].trim());
	candidates.push(raw.trim().replace(/^```[a-zA-Z]*\s*/, ''));
	for (const text of candidates) {
		const first = (ch) => text.indexOf(ch) + 1 || Infinity;
		let found = attempt(text);
		for (const [open, close] of [['{', '}'], ['[', ']']].sort((x, y) => first(x[0]) - first(y[0])))
			found ||= attempt(text.slice(text.indexOf(open), text.lastIndexOf(close) + 1));
		if (found) return found;
	}
	return null;
}
/** Up to `max` valid items; each malformed item is dropped alone. */
function pickItems(raw, keys, max, map) {
	const data = extractJson(raw), items = [];
	const list = Array.isArray(data) ? data : keys.map((key) => data?.[key]).find(Array.isArray) || [];
	for (const item of list) {
		const value = items.length < max && isObj(item) ? map(item, items) : null;
		if (value) items.push(value);
	}
	return { ok: Boolean(data), data: Array.isArray(data) ? {} : data, items };
}
/** { ok, rewrite, items[≤5] }. An item whose `from` is not in the draft is kept with matched: false. */
function parseRewriteResponse(raw, draft = '') {
	const haystack = normalizeText(draft);
	const { data, items } = pickItems(raw, ['items', 'suggestions', 'changes'], 5, (item) => {
		const from = str(item.from) && cleanText(item.from, 200), to = str(item.to) && cleanText(item.to, 200), needle = normalizeText(from);
		return from && to && {
			from, to, why: cleanText(item.why, 300), collocation: cleanText(item.collocation, 80), ipa: cleanText(item.ipa, 60),
			stress: cleanText(item.stress, 60), example: cleanText(item.example, 240), matched: Boolean(needle) && haystack.includes(needle),
		};
	});
	const rewrite = cleanBlock(data?.rewrite ?? data?.text, 4000);
	return { ok: Boolean(rewrite || items.length), rewrite, items };
}
/** { ok, summary, items[≤3] } with items { from, to, why }. */
function parseSpeakingFeedback(raw) {
	const { ok, data, items } = pickItems(raw, ['items', 'corrections'], 3, (item) => {
		const from = cleanText(item.from ?? item.said, 300), to = cleanText(item.to ?? item.better, 300);
		return from && to && { from, to, why: cleanText(item.why, 300) };
	});
	return { ok, summary: cleanText(data?.summary, 300), items };
}
/** { ok, items[≤5] } of card drafts found in the chat. */
function parseChatCandidates(raw) {
	const { ok, items } = pickItems(raw, ['items', 'candidates'], 5, (item, seen) => {
		const content = cardContent(item);
		return content.term && !seen.some((x) => normalizeText(x.term) === normalizeText(content.term)) && content;
	});
	return { ok, items };
}
function parseEnrichResult(raw) {
	let data = extractJson(raw);
	if (Array.isArray(data)) data = data[0];
	if (!isObj(data)) return null;
	const out = {};
	for (const [key, value] of Object.entries(cardContent({ ...data, term: data.term ?? '' })))
		if (!['term', 'kind', 'register'].includes(key) && (Array.isArray(value) ? value.length : value)) out[key] = value;
	if (KINDS.includes(data.kind)) out.kind = data.kind;
	if (REGISTERS.includes(data.register)) out.register = data.register;
	return Object.keys(out).length ? out : null;
}

function resolveScenario(id, customText) {
	if (id !== CUSTOM_SCENARIO) return SCENARIOS.find((s) => s.id === id) || SCENARIOS[0];
	const text = cleanText(customText, 300);
	return scenario(CUSTOM_SCENARIO, text ? `Custom: ${text.slice(0, 60)}` : 'Custom scenario',
		'a conversation partner who fits the scenario', text || 'Have a natural everyday conversation.', "Sounds good, I'm ready. Go ahead.");
}
function transcriptText(turns, max = 8000) {
	const text = turns.map((t) => `${t.role === 'user' ? 'Learner' : 'Partner'}: ${t.text}`).join('\n');
	return text.slice(Math.max(0, text.length - max));
}
const JSON_ONLY = 'Return only JSON, no markdown:';
const LEARNER = 'a Chinese-speaking learner';
const STRESS = 'syllables joined by · with the stressed one in capitals, e.g. com·FORT·a·ble';
const roleplayInstructions = (sc) => `You are ${sc.role} in a short English speaking practice.
Scenario: ${sc.title}. The learner's goal: ${sc.goal}
Use natural everyday English. Reply in 1–3 short sentences and end with a question. Do not correct mistakes now.`;
const buildVoiceInstructions = (sc, turns = []) => `${roleplayInstructions(sc)}\n${turns.length
	? `Continue this conversation:\n${transcriptText(turns, 6000)}` : `Start by saying: "${sc.opener}"`}`;
const buildRoleplayPrompt = (sc, turns) =>
	`${roleplayInstructions(sc)}\n\nConversation so far:\n${transcriptText(turns)}\n\nWrite only the partner's next reply as plain text.`;
const buildFeedbackPrompt = (sc, turns) => `You are a kind English speaking coach. Read the learner's lines in this practice (scenario: ${sc.title}).
Pick up to 3 corrections that make the learner sound most natural, or none.
${JSON_ONLY} {"summary":"one short encouraging sentence","items":[{"from":"what the learner said","to":"a more natural way","why":"short reason"}]}

Conversation:\n${transcriptText(turns)}`;
const buildRewritePrompt = (draft, tone) => `You are an English writing coach for ${LEARNER}.
Rewrite the draft so it sounds natural as ${TONES[Object.hasOwn(TONES, tone) ? tone : 'neutral']}. Keep the meaning, facts, names and length.
List up to 5 of the most useful changes; "from" must quote the draft exactly.
${JSON_ONLY} {"rewrite":"...","items":[{"from":"...","to":"...","why":"short reason","collocation":"optional","ipa":"optional","stress":"optional, ${STRESS}","example":"optional"}]}

Draft:\n"""\n${String(draft).slice(0, DRAFT_MAX)}\n"""`;
const buildEnrichPrompt = (term, context = '') => `Fill in a vocabulary card for the English expression "${term}" for ${LEARNER}.
${JSON_ONLY} {"kind":"word or phrase","meaningZh":"short Simplified Chinese meaning","example":"natural everyday sentence","cloze":"the example with ____ for the expression","collocations":["up to 3"],"ipa":"IPA","stress":"${STRESS}","note":"one short usage tip","register":"casual, neutral or formal"}${context ? `\nContext: "${cleanText(context, 400)}"` : ''}`;
function buildPullPrompt(messages) {
	let budget = 8000;
	const lines = [];
	for (const m of [...messages].reverse()) {
		const text = cleanText(m.content, 1200).slice(0, Math.max(0, budget));
		if (text) lines.unshift(`${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
		budget -= text.length;
	}
	return `From the chat below, pick up to 5 English words or expressions worth saving for ${LEARNER}. Skip names and code.
${JSON_ONLY} {"items":[{"term":"...","kind":"word or phrase","meaningZh":"short Simplified Chinese meaning","example":"from the chat if possible","note":"short usage tip"}]}

Chat:\n${lines.join('\n')}`;
}

const oops = (code) => Object.assign(new Error(code), { code });
const codeOf = (e) => (e && str(e.code) ? e.code : 'E_FAILED');
const ERROR_TEXT = {
	E_PERMISSION: 'AI is off for this Mod; everything else works.',
	E_LIMIT: 'Limit reached. Try again soon.',
	E_FORMAT: 'The reply was malformed.',
	E_FAILED: 'The request failed.',
	E_GONE: 'That card was deleted in another window.',
};
const NO_RETRY = ['E_PERMISSION', 'E_GONE'];
const GPT_REASONS = { setting: 'Off in Settings.', 'no-card': 'Needs an enabled OpenAI API card with gpt-live-1.1.', budget: 'Spending limit reached.', cooldown: 'Cooling down.', busy: 'Another live session is on.' };
const emptyDaily = () => ({ reviewed: 0, newReviewed: 0, reviewDone: false, speak: false, write: false, saved: 0 });
function normDaily(raw) {
	const d = extractJson(raw), out = emptyDaily();
	if (d) for (const key in out) out[key] = typeof out[key] === 'boolean' ? d[key] === true : count(d[key]);
	return out;
}
const SENT_HINT = 'Added to your message box. Review it, then send.';
const ignore = (value) => void Promise.resolve(value).catch(() => {});

/**
 * Everything behind the view. `api` is window.pugport or a test stub.
 * options: { now = () => new Date(), reviewLimit = 20, newLimit = 5, modelTimeoutMs = 120000 }
 */
function createCoachController(api, options = {}) {
	const now = typeof options.now === 'function' ? options.now : () => new Date();
	const { reviewLimit = 20, newLimit = 5, modelTimeoutMs = 120000 } = options;
	const listeners = new Set(), cards = new Map(), pending = new Map(), early = new Map(), offs = [], adding = new Set();
	let revision = 0, writing = Promise.resolve(), voice = null, voiceOffs = [], statusAction = null;
	let loadSeq = 0, touched = null, saving = false, dailyBase = emptyDaily(), dailyWrites = Promise.resolve();
	const nowMs = () => now().getTime();
	const s = {
		loading: true, attached: true, visible: true, today: dayOf(now()), cardsVersion: 0, status: null,
		speaker: typeof api?.ui?.speak === 'function', daily: emptyDaily(), review: null,
		prefs: { tone: 'slack', duration: 3, scenarioId: SCENARIOS[0].id, custom: '', mode: 'text', practice: 'speak' },
		voice: { local: false, gptLive: false, localReason: '', gptReason: '' },
		speak: null, resume: null, feedback: null, write: { busy: false, result: null }, pull: null, busy: {},
	};
	const emit = () => { for (const listener of listeners) listener(s); };
	function setStatus(text, tone = 'info', action = null) {
		s.status = text ? { text, tone, action: action ? action.label : '' } : null;
		statusAction = action ? action.run : null;
	}
	const tell = (text, tone, value = null) => { setStatus(text, tone); emit(); return value; };
	function fail(error, prefix, retry, value = null) {
		const code = codeOf(error);
		if (s.attached && code !== 'E_DETACHED') {
			setStatus(`${prefix} ${ERROR_TEXT[code] || ERROR_TEXT.E_FAILED}`, 'error', retry && !NO_RETRY.includes(code) ? { label: 'Try again', run: retry } : null);
			emit();
		}
		return value;
	}
	const guard = () => { if (!s.attached) throw oops('E_DETACHED'); };

	// chat state: activeSession + preferences
	function parseSession(raw) {
		const data = extractJson(raw);
		const turns = (Array.isArray(data?.turns) ? data.turns : []).filter((t) => (t?.role === 'user' || t?.role === 'assistant') && cleanBlock(t.text, 600))
			.map((t) => ({ role: t.role, text: cleanBlock(t.text, 600) })).slice(-40);
		if (!turns.length) return null;
		return {
			id: cleanId(data.id) || makeId(), turns, startedAt: cleanText(data.startedAt, 40),
			scenario: str(data.scenario?.title) ? data.scenario : resolveScenario(data.scenario?.id),
			mode: MODES.includes(data.mode) ? data.mode : 'text', duration: DURATIONS.includes(data.duration) ? data.duration : 3,
			elapsedMs: Number.isFinite(data.elapsedMs) && data.elapsedMs > 0 ? data.elapsedMs : 0, liveSince: 0, seq: turns.length,
		};
	}
	// session clock: elapsedMs survives hide/stop/reload, so Resume never renews the time or money cap
	const elapsed = (talk) => talk.elapsedMs + (talk.liveSince ? Math.max(0, nowMs() - talk.liveSince) : 0);
	function pauseClock(talk) {
		if (!talk) return;
		talk.elapsedMs = elapsed(talk);
		talk.liveSince = 0;
	}
	/** What a GPT Live Resume may still use: whole minutes (host minimum 1) and their cost. */
	function remainingCap(talk) {
		const minutes = Math.max(0, Math.floor(talk.duration - elapsed(talk) / 60000));
		return { minutes, costUsd: round2(minutes * GPT_LIVE_USD_PER_MIN) };
	}
	/** null unless Resume would start GPT Live; then the cap the learner must confirm. */
	function resumeCap() {
		const t = s.resume;
		if (t?.mode !== 'gpt-live' || !modeAvailable('gpt-live')) return null;
		const cap = remainingCap(t);
		return cap.minutes >= 1 ? cap : { minutes: 0, costUsd: 0, exhausted: true };
	}
	async function setState(values) {
		for (let attempt = 0; attempt < 3 && s.attached; attempt++) {
			try { return void (revision = (await api.state.set({ values, expectedRevision: revision })).revision); } catch (error) {
				if (codeOf(error) !== 'E_CONFLICT') throw error;
				revision = (await api.state.get()).revision;
			}
		}
	}
	/** Serialized writes of activeSession + preferences. */
	function persistState() {
		if (!s.attached || typeof api?.state?.set !== 'function') return writing;
		const talk = s.speak || s.resume;
		const values = { activeSession: talk ? JSON.stringify({ ...talk, busy: false, again: false, liveSince: 0, elapsedMs: elapsed(talk) }) : '', preferences: JSON.stringify(s.prefs) };
		return (writing = writing.then(() => setState(values)).catch(() => {}));
	}
	function setPrefs(patch, save = true) {
		const p = s.prefs;
		if (Object.hasOwn(TONES, patch.tone)) p.tone = patch.tone;
		if (DURATIONS.includes(Number(patch.duration))) p.duration = Number(patch.duration);
		if (patch.scenarioId === CUSTOM_SCENARIO || SCENARIOS.some((x) => x.id === patch.scenarioId)) p.scenarioId = patch.scenarioId;
		if (str(patch.custom)) p.custom = patch.custom.slice(0, 300);
		if (MODES.includes(patch.mode)) p.mode = patch.mode;
		if (patch.practice === 'speak' || patch.practice === 'write') p.practice = patch.practice;
		if (save) { void persistState(); emit(); }
	}

	// storage: collection 'cards' (card:<id>) and 'daily' (day:<YYYY-MM-DD>)
	const readDaily = async (day) => normDaily((await api.storage.get({ collection: 'daily', keys: [`day:${day}`] }))?.items?.[0]?.value);
	/** Stored progress (maybe from another window) plus what this window added since its last read. */
	function mergeDaily(stored) {
		const out = {};
		for (const key in stored) out[key] = typeof stored[key] === 'boolean' ? stored[key] || s.daily[key] : stored[key] + Math.max(0, s.daily[key] - dailyBase[key]);
		s.daily = out;
		dailyBase = stored;
	}
	function saveDaily() {
		if (!s.attached) return dailyWrites;
		const day = s.today;
		return (dailyWrites = dailyWrites.then(async () => {
			const stored = await readDaily(day);
			if (day !== s.today || !s.attached) return;
			mergeDaily(stored);
			const value = { ...s.daily };
			await api.storage.put({ collection: 'daily', items: [{ key: `day:${day}`, value: JSON.stringify(value) }] });
			dailyBase = value;
		}).catch(() => {}));
	}
	const forget = (id) => { cards.delete(id); touched?.add(id); s.cardsVersion++; };
	/** Updates refuse to resurrect a card deleted in another window. */
	async function putCard(card, isNew = false) {
		guard();
		if (!isNew && !(await api.storage.get({ collection: 'cards', keys: [cardKey(card.id)] }))?.items?.length) {
			forget(card.id);
			throw oops('E_GONE');
		}
		await api.storage.put({ collection: 'cards', items: [{ key: cardKey(card.id), value: JSON.stringify(card) }] });
		cards.set(card.id, card);
		touched?.add(card.id);
		s.cardsVersion++;
	}
	async function load() {
		const seq = ++loadSeq, lastDay = s.today, mine = new Set();
		const stale = () => seq !== loadSeq;
		touched = mine; // writes made while this load pages win over what it read
		Object.assign(s, { loading: true, today: dayOf(now()), review: null });
		if (s.today !== lastDay) {
			s.daily = emptyDaily();
			dailyBase = emptyDaily();
		}
		tell('Loading your Notebook…');
		try {
			const state = await Promise.resolve(api.state?.get?.()).catch(() => null);
			if (stale()) return;
			if (Number.isInteger(state?.revision)) revision = state.revision;
			const prefs = extractJson(state?.values?.preferences);
			if (prefs) setPrefs(prefs, false);
			if (!s.speak) s.resume = parseSession(state?.values?.activeSession);
			const loaded = new Map();
			let cursor;
			do { // page until no cursor: 1,000+ cards load
				const page = await api.storage.list({ collection: 'cards', prefix: 'card:', limit: 200, ...(cursor ? { cursor } : {}) });
				if (stale()) return;
				for (const item of page?.items ?? []) {
					const card = parseStoredCard(item.value, item.key);
					if (card) loaded.set(card.id, card);
				}
				cursor = page?.cursor || undefined;
			} while (cursor && s.attached);
			const stored = await readDaily(s.today);
			if (stale()) return;
			for (const id of mine) {
				if (cards.has(id)) loaded.set(id, cards.get(id));
				else loaded.delete(id);
			}
			cards.clear();
			for (const [id, card] of loaded) cards.set(id, card);
			s.cardsVersion++;
			mergeDaily(stored);
			setStatus('');
		} catch (error) {
			if (stale()) return;
			fail(error, "Couldn't load your Notebook.", load);
		} finally {
			if (!stale()) touched = null;
		}
		s.loading = false;
		emit();
		void checkVoice();
	}

	// model.run, resolved by the matching `model` event
	function onModel(event) {
		if (!event?.runId) return;
		const waiter = pending.get(event.runId);
		if (waiter) return void (pending.delete(event.runId), waiter(event));
		early.set(event.runId, event); // the event can beat run()'s reply
		if (early.size > 20) early.delete(early.keys().next().value);
	}
	async function runModel(prompt, format) {
		guard();
		if (typeof api?.model?.run !== 'function') throw oops('E_PERMISSION');
		let runId;
		try { runId = (await api.model.run({ prompt: prompt.slice(0, 20000), format }))?.runId; } catch (error) {
			throw oops(codeOf(error));
		}
		if (!runId) throw oops('E_FAILED');
		if (!s.attached) { ignore(api.model.cancel?.({ runId })); throw oops('E_DETACHED'); }
		const event = early.get(runId) ?? await new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(runId);
				ignore(api.model.cancel?.({ runId }));
				reject(oops('E_TIMEOUT'));
			}, modelTimeoutMs);
			pending.set(runId, (value) => { clearTimeout(timer); value instanceof Error ? reject(value) : resolve(value); });
		});
		early.delete(runId);
		if (event.status === 'completed') return str(event.text) ? event.text : '';
		// The host's strict JSON check fails prose-wrapped JSON; the tolerant parser may still recover it.
		if (format === 'json' && event.status === 'failed' && event.error === 'E_FORMAT' && str(event.text) && event.text.trim()) return event.text;
		throw oops(event.status === 'cancelled' ? 'E_CANCELLED' : event.error || 'E_FAILED');
	}

	// pronunciation: ui.speak only, never voice.start
	async function speak(text, slow = false) {
		const clean = cleanText(text, 300);
		if (!s.speaker || !s.attached || !clean) return false;
		try {
			await api.ui.speak({ text: clean, language: 'en-US', rate: slow ? 0.75 : 1 });
			return true;
		} catch (error) {
			const code = codeOf(error);
			if (code === 'E_UNAVAILABLE' && s.visible && !voice) {
				s.speaker = false;
				return tell('Pronunciation playback is not available here.', 'info', false);
			}
			return false;
		}
	}

	// review
	const allCards = () => [...cards.values()];
	const dueQueue = () => buildDailyQueue(allCards(), s.today, { reviewLimit, newLimit: Math.max(0, newLimit - s.daily.newReviewed) });
	const currentCard = () => (s.review ? cards.get(s.review.queue[s.review.index]) || null : null);
	function startReview() {
		if (!s.attached || s.loading) return;
		const queue = dueQueue();
		if (!queue.length) {
			s.daily.reviewDone = true;
			saveDaily();
			return tell('Nothing is due right now.', 'ok');
		}
		s.review = { queue: queue.map((c) => c.id), index: 0, revealed: false, answer: '', verdict: null, counts: { forgot: 0, fuzzy: 0, remembered: 0 }, requeued: {} };
		tell('');
	}
	function checkAnswer(text) {
		const r = s.review, card = currentCard();
		if (!card || r.revealed) return null;
		Object.assign(r, { answer: String(text ?? ''), revealed: true, verdict: checkRecallAnswer(text, card.term) });
		emit();
		return r.verdict;
	}
	async function rate(rating) {
		const r = s.review, card = currentCard();
		if (!s.attached || !card || !r.revealed || !RATINGS.includes(rating)) return;
		const next = scheduleCard(card, rating, s.today);
		r.counts[rating]++;
		s.daily.reviewed++;
		if (isNewCard(card)) s.daily.newReviewed++;
		// forgot: again later this session (max twice) and tomorrow
		if (rating === 'forgot' && count(r.requeued[card.id]) < 2) {
			r.requeued[card.id] = count(r.requeued[card.id]) + 1;
			r.queue.splice(Math.min(r.index + 4, r.queue.length), 0, card.id);
		}
		cards.set(next.id, next);
		s.cardsVersion++;
		Object.assign(r, { index: r.index + 1, revealed: false, answer: '', verdict: null });
		while (r.index < r.queue.length && !cards.has(r.queue[r.index])) r.index++;
		if (r.index >= r.queue.length) finishReview();
		emit();
		const save = () => putCard(cards.get(next.id) || next).catch((error) => fail(error, "Couldn't save that review.", save));
		await save();
		saveDaily();
	}
	function finishReview() {
		const { counts } = s.review;
		s.review = null;
		s.daily.reviewDone = true;
		saveDaily();
		setStatus(`Review done: ${counts.remembered} remembered, ${counts.fuzzy} fuzzy, ${counts.forgot} to see again tomorrow.`, 'ok');
	}
	function endReview() {
		if (s.review?.index > 0) finishReview();
		else s.review = null;
		emit();
	}
	/** Review, one micro-task, save 1–3 expressions. No streaks. */
	function todayPlan() {
		const due = s.loading ? 0 : dueQueue().length, d = s.daily;
		const steps = [
			{ id: 'review', title: 'Review due cards', done: d.reviewDone || (!s.loading && !due),
				detail: d.reviewDone ? `${d.reviewed} reviewed today.` : due ? `${due} ready. About 2 minutes.` : 'Nothing due.' },
			{ id: 'task', title: 'One small task', done: d.speak || d.write,
				detail: d.speak ? 'Speaking practice done.' : d.write ? 'Writing polish done.' : 'A 3-minute roleplay or one writing polish.' },
			{ id: 'save', title: 'Save 1–3 new expressions', done: d.saved > 0, detail: d.saved ? `${d.saved} saved today.` : 'Keep what you want to remember.' },
		];
		return { due, steps, done: steps.every((step) => step.done) };
	}

	// speaking: Text roleplay (default), Local voice, GPT Live. Never upgraded automatically.
	function speakModes() {
		const v = s.voice;
		return [
			{ id: 'text', label: 'Text roleplay', detail: 'Type back and forth.', available: true },
			{ id: 'local', label: 'Local voice', available: v.local, detail: v.local ? 'Your microphone and the on-device voice.' : v.localReason || 'Checking…' },
			{ id: 'gpt-live', label: 'GPT Live', available: v.gptLive, detail: v.gptLive
				? `Most natural. $${GPT_LIVE_USD_PER_MIN.toFixed(2)}/min, capped by your length.` : GPT_REASONS[v.gptReason] || 'Not available right now.' },
		];
	}
	const modeAvailable = (mode) => speakModes().some((m) => m.id === mode && m.available);
	async function checkVoice() {
		try {
			const st = await api.voice.status();
			// `available` also covers GPT Live alone; only localAvailable says a local session can start.
			const local = typeof st?.localAvailable === 'boolean' ? st.localAvailable : Boolean(st?.available && st?.provider === 'local');
			s.voice = { local, gptLive: Boolean(st?.gptLive?.available),
				localReason: local ? '' : 'Local voice is not available on this device.', gptReason: st?.gptLive?.reason || '' };
		} catch (error) {
			s.voice = { local: false, gptLive: false, gptReason: '', localReason: `Voice is not ${codeOf(error) === 'E_PERMISSION' ? 'allowed for this Mod' : 'available right now'}.` };
		}
		if (!modeAvailable(s.prefs.mode)) s.prefs.mode = 'text';
		emit();
	}
	function addTurn(talk, role, text) {
		const clean = cleanBlock(text, 600).replace(/^(partner|coach|assistant)\s*:\s*/i, '');
		if (!clean) return;
		talk.turns = [...talk.turns, { role, text: clean }].slice(-40);
		talk.seq = count(talk.seq) + 1; // keeps counting after turns cap at 40, so the view re-renders
		void persistState(); // saved every turn, for Resume
		emit();
	}
	async function reply(talk) {
		if (talk.busy) return void (talk.again = true);
		talk.busy = true;
		emit();
		try {
			do {
				talk.again = false;
				const text = await runModel(buildRoleplayPrompt(talk.scenario, talk.turns), 'text');
				if (s.speak !== talk) return;
				addTurn(talk, 'assistant', text);
				const last = talk.turns.at(-1);
				if (voice && talk.mode === 'local' && last.role === 'assistant') await Promise.resolve(voice.say(last.text)).catch(() => {});
			} while (talk.again && s.speak === talk);
		} catch (error) {
			if (s.speak === talk) fail(error, "Couldn't get a reply.", () => reply(talk));
		} finally {
			talk.busy = false;
			emit();
		}
	}
	/** A GPT Live Resume needs `confirm` equal to resumeCap(); a spent session continues as text. */
	async function startSpeaking(from, confirm) {
		if (!s.attached || s.speak) return false;
		const sc = from ? from.scenario : resolveScenario(s.prefs.scenarioId, s.prefs.custom);
		let mode = modeAvailable(from ? from.mode : s.prefs.mode) ? (from ? from.mode : s.prefs.mode) : 'text';
		const duration = from ? from.duration : s.prefs.duration;
		let maxMinutes = duration;
		if (from && mode === 'gpt-live') {
			const cap = remainingCap(from);
			if (cap.minutes < 1) mode = 'text'; // never a fresh full paid session from Resume
			else if (confirm?.minutes !== cap.minutes || confirm?.costUsd !== cap.costUsd)
				return tell(`Confirm GPT Live first: up to ${cap.minutes} min or $${cap.costUsd.toFixed(2)}.`, 'info', false);
			else maxMinutes = cap.minutes;
		}
		const talk = { id: from?.id || makeId(), scenario: sc, mode, duration, startedAt: now().toISOString(), turns: from ? from.turns.slice() : [],
			busy: false, elapsedMs: from ? elapsed(from) : 0, liveSince: 0, seq: count(from?.seq) };
		Object.assign(s, { feedback: null, resume: null, speak: talk });
		setStatus('');
		if (mode === 'text') {
			talk.liveSince = nowMs();
			if (!talk.turns.length) addTurn(talk, 'assistant', sc.opener);
			else if (talk.turns.at(-1).role === 'user') void reply(talk);
			void persistState();
			emit();
			return true;
		}
		talk.busy = true;
		emit();
		const input = { instructions: buildVoiceInstructions(sc, talk.turns), language: 'en-US', provider: mode, maxMinutes };
		if (mode === 'gpt-live') input.maxCostUsd = round2(maxMinutes * GPT_LIVE_USD_PER_MIN);
		try {
			const handle = await api.voice.start(input);
			if (!s.attached || s.speak !== talk || (handle.provider === 'gpt-live' && mode !== 'gpt-live')) {
				ignore(handle.stop()); // never an unrequested GPT Live
				if (s.speak === talk) {
					Object.assign(s, { speak: null, resume: from || null });
					setStatus('Voice did not start as chosen.', 'error');
				}
				return false;
			}
			attachVoice(handle, talk);
			if (handle.provider === 'local') { // local voice replies via model.run
				if (!talk.turns.length) addTurn(talk, 'assistant', sc.opener);
				ignore(handle.say(talk.turns.length > 1 ? "Let's pick up where we left off." : sc.opener));
			}
			return true;
		} catch (error) {
			if (s.speak === talk) Object.assign(s, { speak: null, resume: from || null });
			return fail(error, "Couldn't start voice.", () => startSpeaking(from, confirm), false);
		} finally {
			talk.busy = false;
			emit();
		}
	}
	function attachVoice(handle, talk) {
		voice = handle;
		talk.liveSince = nowMs(); // the cap clock runs only while the voice session is live
		const local = handle.provider === 'local';
		voiceOffs = [
			handle.on('transcript', (t) => {
				if (!t.final || s.speak !== talk || (local && t.role === 'assistant')) return;
				addTurn(talk, t.role, t.text);
				if (local && t.role === 'user') void reply(talk);
			}),
			handle.on('error', (t) => tell(t.code === 'E_MIC' ? 'The microphone is not available.' : "Didn't catch that. Try again.", 'error')),
			handle.on('ended', (t) => onVoiceEnded(talk, t.reason)),
		];
	}
	function detachVoice() {
		for (const off of voiceOffs) if (typeof off === 'function') off();
		voiceOffs = [];
		voice = null;
	}
	function onVoiceEnded(talk, reason) {
		detachVoice();
		pauseClock(talk);
		if (s.speak !== talk) return;
		if (!['hidden', 'detached', 'error'].includes(reason)) return void finishSpeaking();
		Object.assign(s, { resume: talk, speak: null });
		void persistState();
		emit();
	}
	function onVisibility(event) {
		s.visible = Boolean(event?.visible);
		if (!s.visible && s.speak) { // host stops the mic; keep for Resume
			s.resume = s.speak;
			if (s.speak.mode === 'text') {
				pauseClock(s.speak);
				s.speak = null;
			}
			void persistState();
		}
		if (s.visible && dayOf(now()) !== s.today) void load();
		emit();
	}
	/** false at once when refused; otherwise the turn is appended now and a promise follows the reply. */
	function sendRoleplay(text) {
		const talk = s.speak, clean = cleanBlock(String(text ?? ''), 600);
		if (!s.attached || talk?.mode !== 'text' || !clean || talk.busy) return false;
		addTurn(talk, 'user', clean);
		return reply(talk).then(() => true);
	}
	async function endSpeaking() {
		const talk = s.speak;
		if (!talk) return;
		if (voice) {
			const handle = voice;
			await Promise.resolve(handle.stop()).catch(() => {});
			if (voice !== handle) return; // already finished by "ended"
			detachVoice();
		}
		if (s.speak === talk) await finishSpeaking();
	}
	async function finishSpeaking() {
		const talk = s.speak || s.resume;
		if (!talk) return;
		pauseClock(talk);
		Object.assign(s, { speak: null, resume: null });
		void persistState();
		if (!talk.turns.some((t) => t.role === 'user')) return tell('Session ended. Say a few lines to get corrections.');
		s.daily.speak = true;
		saveDaily();
		s.feedback = { busy: true, summary: '', items: [], scenario: talk.scenario, turns: talk.turns };
		await loadFeedback();
	}
	async function loadFeedback() {
		const fb = s.feedback;
		if (!fb) return;
		fb.busy = true;
		emit();
		try {
			const parsed = parseSpeakingFeedback(await runModel(buildFeedbackPrompt(fb.scenario, fb.turns), 'json'));
			if (!parsed.ok) throw oops('E_FORMAT');
			fb.items = parsed.items.map((item) => ({ ...item, saved: Boolean(findByTerm(item.to)) }));
			fb.summary = parsed.summary || (fb.items.length ? '' : 'That sounded natural. No corrections.');
			setStatus('');
		} catch (error) {
			fail(error, "Couldn't get corrections.", loadFeedback);
		}
		fb.busy = false;
		emit();
	}

	// notebook
	function findByTerm(term) {
		const key = normalizeText(term);
		for (const card of cards.values()) if (key && normalizeText(card.term) === key) return card;
		return null;
	}
	async function addCard(input, quiet = false) {
		const existing = findByTerm(input.term), key = normalizeText(input.term);
		if (existing || adding.has(key)) return quiet ? null : tell(`"${existing?.term || cleanText(input.term, 80)}" is already in your Notebook.`);
		const card = createCard({ ...input, id: undefined, createdAt: now().toISOString() }, s.today);
		adding.add(key); // a double click must not write two keys for one expression
		try { await putCard(card, true); } finally { adding.delete(key); }
		s.daily.saved++;
		saveDaily();
		return quiet ? card : tell(`Saved "${card.term}" to your Notebook.`, 'ok', card);
	}
	/** Single-flight: a second Save while one is writing is ignored (returns null). */
	async function saveCard(input, id) {
		if (!s.attached || saving) return null;
		if (!cleanText(input?.term, 80)) return tell('Type the expression first.');
		saving = true;
		try {
			if (!id || !cards.has(id)) return await addCard(input);
			const card = updateCard(cards.get(id), input);
			await putCard(card);
			return tell(`Updated "${card.term}".`, 'ok', card);
		} catch (error) {
			return fail(error, "Couldn't save the card.", () => saveCard(input, id));
		} finally {
			saving = false;
		}
	}
	async function deleteCard(id) {
		const card = cards.get(id);
		if (!card || !s.attached) return false;
		try {
			await api.storage.delete({ collection: 'cards', keys: [cardKey(id)] });
			forget(id);
			return tell(`Deleted "${card.term}".`, 'info', true);
		} catch (error) {
			return fail(error, "Couldn't delete the card.", () => deleteCard(id), false);
		}
	}
	/** Without model:run permission, saves the card as typed. */
	async function aiFill(input) {
		const term = cleanText(input?.term, 80);
		if (!term) return tell('Type the expression first.');
		s.busy.fill = true;
		tell('');
		try {
			const fields = parseEnrichResult(await runModel(buildEnrichPrompt(term, input.example), 'json'));
			if (!fields) throw oops('E_FORMAT');
			return { fields };
		} catch (error) { // the AI Fill button is the retry
			if (codeOf(error) !== 'E_PERMISSION') return fail(error, "AI Fill didn't work.");
			s.busy.fill = false;
			const saved = await saveCard(input, input.id);
			if (saved) setStatus(`AI Fill is not allowed, so "${saved.term}" was saved as typed.`, 'ok');
			return { saved };
		} finally {
			s.busy.fill = false;
			emit();
		}
	}
	async function pullFromChat() {
		if (!s.attached) return;
		s.pull = { busy: true, items: [] };
		tell('');
		try {
			const messages = ((await api.messages.list({ limit: 30 })) || []).filter((m) => /^(user|assistant)$/.test(m.role) && cleanText(m.content, 1));
			if (!messages.length) throw oops('E_EMPTY');
			const parsed = parseChatCandidates(await runModel(buildPullPrompt(messages), 'json'));
			if (!parsed.ok) throw oops('E_FORMAT');
			const items = parsed.items.map((item) => ({ ...item, exists: Boolean(findByTerm(item.term)) }));
			for (const item of items) item.selected = !item.exists;
			s.pull = items.length ? { busy: false, items } : null;
			tell(items.length ? '' : 'No new expressions found in this chat.');
		} catch (error) {
			s.pull = null;
			if (codeOf(error) === 'E_EMPTY') tell('This chat has no messages yet.');
			else fail(error, "Couldn't pull from the chat.", pullFromChat);
		}
	}
	async function savePulled(indexes) {
		const pull = s.pull;
		if (!pull || pull.busy) return 0;
		let saved = 0;
		try {
			for (const item of indexes.map((i) => pull.items[i])) {
				if (!item || item.exists) continue;
				if (await addCard(item, true)) saved++;
				item.exists = true;
			}
			s.pull = null;
			return tell(saved ? `Saved ${saved} expression${saved === 1 ? '' : 's'}.` : 'Nothing new was selected.', 'ok', saved);
		} catch (error) {
			return fail(error, "Couldn't save them.", () => savePulled(indexes), saved);
		}
	}
	/** Click-only. Fills the message box; never sends. */
	async function insertIntoChat(text, done) {
		if (!s.attached) return false;
		try {
			await api.composer.insert({ text: text.slice(0, 16000), mode: 'append' });
			return tell(done, 'ok', true);
		} catch (error) {
			return fail(error, "Couldn't add to your message box.", null, false);
		}
	}
	async function askInChat(id) {
		const card = cards.get(id);
		const example = card?.example ? ` For example: "${card.example}".` : '';
		if (card && await insertIntoChat(`Can you help me with the English ${card.kind === 'word' ? 'word' : 'expression'} "${card.term}"?${example} When do I use it? Give two natural examples and common mistakes.`,
			SENT_HINT)) ignore(api.ui?.chat?.({ open: true }));
	}

	// writing
	async function polish(draft, tone) {
		const text = String(draft ?? '').trim().slice(0, DRAFT_MAX);
		if (!s.attached) return null;
		if (!text) return tell('Write or paste a draft first.');
		if (Object.hasOwn(TONES, tone) && tone !== s.prefs.tone) setPrefs({ tone });
		s.write = { busy: true, result: null };
		tell('');
		try {
			const parsed = parseRewriteResponse(await runModel(buildRewritePrompt(text, s.prefs.tone), 'json'), text);
			if (!parsed.ok) throw oops('E_FORMAT');
			s.write = { busy: false, result: { rewrite: parsed.rewrite, items: parsed.items.map((item) => ({ ...item, saved: Boolean(findByTerm(item.to)) })) } };
			s.daily.write = true;
			saveDaily();
		} catch (error) {
			s.write = { busy: false, result: null };
			fail(error, "Couldn't polish the draft.", () => polish(text, tone));
		}
		emit();
		return s.write.result;
	}
	async function saveFrom(item, kind) {
		if (!item || item.saved) return null;
		try {
			const card = await addCard({ kind, term: item.to, note: `Instead of "${item.from}"${item.why ? `: ${item.why}` : '.'}`, example: item.example,
				collocations: item.collocation ? [item.collocation] : [], ipa: item.ipa, stress: item.stress });
			item.saved = true;
			emit();
			return card;
		} catch (error) {
			return fail(error, "Couldn't save to your Notebook.", () => saveFrom(item, kind));
		}
	}

	// lifecycle
	function onDetached() {
		s.attached = false;
		if (voice) {
			const handle = voice;
			detachVoice();
			ignore(handle.stop());
		}
		pauseClock(s.speak);
		for (const [runId, waiter] of pending) {
			ignore(api.model.cancel?.({ runId }));
			waiter(oops('E_DETACHED'));
		}
		pending.clear();
		s.review = null;
		tell('English Coach was removed from this chat. Your Notebook stays on this device.');
	}
	function start() {
		const on = (name, listener) => {
			const off = typeof api?.on === 'function' ? api.on(name, listener) : null;
			if (typeof off === 'function') offs.push(off);
		};
		on('model', onModel);
		on('visibility', onVisibility);
		on('detached', onDetached);
		on('state', (state) => { if (Number.isInteger(state?.revision)) revision = state.revision; });
		return load();
	}

	return {
		state: s, getState: () => s, start, load, todayPlan, speakModes, speak, setPrefs,
		subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
		destroy() { for (const off of offs.splice(0)) off(); listeners.clear(); },
		cards: allCards, getCard: (id) => cards.get(id) || null,
		filter: (input) => filterCards(allCards(), input, s.today), dueCount: () => dueQueue().length,
		runStatusAction: () => statusAction?.(), setStatus: (text, tone) => tell(text, tone),
		startReview, currentCard, checkAnswer, rate, endReview,
		startSpeaking: () => startSpeaking(), resumeCap, minutesLeft: (talk) => talk.duration - elapsed(talk) / 60000, resumeSession: async (confirm) => Boolean(s.resume) && startSpeaking(s.resume, confirm),
		finishResume: async () => s.resume && finishSpeaking(), sendRoleplay, endSpeaking,
		saveFeedback: (index) => saveFrom(s.feedback?.items?.[index], 'mistake'),
		polish, saveSuggestion: (index) => saveFrom(s.write.result?.items?.[index], 'phrase'),
		insertRewrite: async () => Boolean(s.write.result?.rewrite) && insertIntoChat(s.write.result.rewrite, SENT_HINT),
		saveCard, deleteCard, aiFill, pullFromChat, savePulled, closePull() { s.pull = null; emit(); },
		askInChat, onModel, onVisibility, onDetached,
	};
}

const EnglishCoachCore = {
	DEFAULT_EASE, MIN_EASE, MAX_INTERVAL, RATINGS, KINDS, DURATIONS, GPT_LIVE_USD_PER_MIN, TONES, SCENARIOS, CUSTOM_SCENARIO,
	dayOf, addDays, normalizeText, checkRecallAnswer, scheduleCard, isNewCard, buildDailyQueue, createCard, updateCard, cardKey,
	parseStoredCard, filterCards, maskTerm, extractJson, parseRewriteResponse, parseSpeakingFeedback, parseChatCandidates,
	parseEnrichResult, resolveScenario, createCoachController, ignore,
};
root.EnglishCoachCore = EnglishCoachCore;
if (typeof module !== 'undefined' && module.exports) module.exports = EnglishCoachCore;
})(globalThis);

// View binding.

(function defineView(root) {
const Core = root.EnglishCoachCore;
const KIND_LABEL = { word: 'Word', phrase: 'Phrase', mistake: 'Mistake' };
const FIELDS = { term: 'f-term', kind: 'f-kind', register: 'f-register', meaningZh: 'f-meaning', example: 'f-example', cloze: 'f-cloze', collocations: 'f-colloc', ipa: 'f-ipa', stress: 'f-stress', note: 'f-note' };
const TABS = ['today', 'practice', 'notebook'];

/** Mounts on a document containing main.html (tests use a stub api). */
function mountEnglishCoach(doc, api, options = {}) {
	const $ = (id) => doc.getElementById(id);
	const app = $('ec-app');
	if (!app) throw new Error('English Coach markup (#ec-app) is missing');
	const ctl = Core.createCoachController(api, options);
	// formSeq: bumped whenever the card form opens, switches card or closes, so a late AI Fill reply is dropped.
	const ui = { tab: 'today', limit: 100, editing: null, confirmDelete: null, confirmResume: false, lastCard: '', formSeq: 0, formDirty: false, polished: '', dirty: false };

	const h = (tag, props, ...kids) => {
		const node = doc.createElement(tag);
		for (const [key, value] of Object.entries(props || {})) {
			if (value == null || value === false) continue;
			if (key === 'class') node.className = value;
			else if (key === 'text') node.textContent = value;
			else if (key === 'checked' || key === 'disabled' || key === 'value') node[key] = value;
			else node.setAttribute(key, String(value));
		}
		for (const kid of kids.flat()) if (kid != null && kid !== false && kid !== '') node.append(typeof kid === 'object' ? kid : doc.createTextNode(String(kid)));
		return node;
	};
	const button = (label, action, extra = {}) => h('button', { type: 'button', 'data-action': action, ...extra }, label);
	const sayButtons = (text) => (text ? [['🔊', 'say', ''], ['0.75×', 'say-slow', ' slowly']].map(([label, action, how]) =>
		button(label, action, { class: 'small ghost', 'data-text': text, 'data-speak': '1', 'aria-label': `Play${how}` })) : []);
	/** All details render on the card, never in a tooltip. */
	function details(card) {
		const dl = h('dl', { class: 'details' });
		const add = (label, value) => value && dl.append(h('dt', { text: label }), h('dd', null, value));
		add('Meaning', card.meaningZh);
		add('Example', card.example);
		if (card.collocations?.length) add('Collocations', h('ul', { class: 'chiplist' }, card.collocations.map((c) => h('li', { text: c }))));
		add('Note', card.note);
		add('Register', card.register);
		return [(card.ipa || card.stress) && h('p', { class: 'pron' }, card.ipa && h('span', { text: card.ipa }), card.stress && h('span', { class: 'stress', text: card.stress })),
			dl.childNodes.length ? dl : null];
	}
	const change = (item) => h('p', { class: 'change' }, h('del', { text: item.from }), ' → ', h('ins', { text: item.to }));
	const saveButton = (item, action, i) => button(item.saved ? 'Saved' : 'Save to Notebook', action, { 'data-index': i, disabled: item.saved, class: 'small' });
	/** Rebuild a list only when its content changed (keeps focus). */
	function setList(list, key, build) {
		if (list.dataset.key === key) return;
		list.dataset.key = key;
		list.replaceChildren(...build().flat().filter(Boolean));
	}
	const show = (id, visible) => { $(id).hidden = !visible; };
	const text = (id, value) => { $(id).textContent = value; };
	const rerender = () => render(ctl.getState());

	function applyTheme(theme) {
		const el = doc.documentElement;
		if (!theme) return;
		el.dataset.theme = el.style.colorScheme = theme.theme === 'dark' ? 'dark' : 'light';
		if (theme.tokens?.['--font']) el.style.setProperty('--font', theme.tokens['--font']);
	}

	function render(s) {
		app.dataset.detached = String(!s.attached);
		for (const tab of app.querySelectorAll('[role="tab"]')) {
			tab.setAttribute('aria-selected', String(tab.dataset.tab === ui.tab));
			tab.tabIndex = tab.dataset.tab === ui.tab ? 0 : -1; // roving focus; arrows move between tabs
		}
		for (const name of TABS) show(`view-${name}`, ui.tab === name);
		show('status', Boolean(s.status));
		$('status').dataset.tone = s.status?.tone || 'info';
		text('status-text', s.status?.text || '');
		text('status-action', s.status?.action || '');
		show('status-action', Boolean(s.status?.action));
		renderResume(s);
		renderToday(s);
		renderPractice(s);
		renderNotebook(s);
		for (const node of app.querySelectorAll('[data-speak]')) node.hidden = !s.speaker;
		if (!s.attached) for (const node of app.querySelectorAll('button, input, select, textarea')) node.disabled = true;
	}

	/** A GPT Live Resume shows what is left of the original cap and needs a second, confirming click. */
	function renderResume(s) {
		const open = Boolean(s.resume && !s.speak && s.attached), cap = open ? ctl.resumeCap() : null;
		if (!cap || cap.exhausted) ui.confirmResume = false;
		show('resume', open);
		show('resume-cost', Boolean(cap));
		if (!open) return;
		const usd = cap ? `$${cap.costUsd.toFixed(2)}` : '';
		text('resume-go', !cap ? 'Resume last session' : cap.exhausted ? 'Resume as text roleplay'
			: ui.confirmResume ? `Confirm GPT Live: up to ${cap.minutes} min / ${usd}` : `Resume GPT Live (up to ${cap.minutes}m / ${usd})`);
		$('resume-go').classList.toggle('primary', ui.confirmResume);
		text('resume-cost', !cap ? '' : cap.exhausted ? 'This GPT Live session used its time and spending cap, so it continues as text roleplay.'
			: `${ui.confirmResume ? 'Press again to start. ' : ''}What is left of this session's cap: ${cap.minutes} min or ${usd}, whichever comes first.`);
	}

	function renderToday(s) {
		const card = ctl.currentCard();
		show('today-plan', !card);
		show('review', Boolean(card));
		if (!card) {
			const plan = ctl.todayPlan();
			setList($('plan'), JSON.stringify(plan), () => plan.steps.map((step, i) => h('li', { 'data-done': String(step.done) },
				h('span', { class: 'dot', 'aria-hidden': 'true', text: step.done ? '✓' : String(i + 1) }),
				h('span', { class: 'step-title', text: step.title }),
				h('p', { class: 'step-detail', text: `${step.done ? 'Done. ' : ''}${step.detail}` }),
				step.id === 'task' && !step.done && h('div', { class: 'step-actions' }, button('Polish one message', 'go-write', { class: 'small' })))));
			show('done', plan.done);
			const next = plan.steps.find((step) => !step.done)?.id;
			const [label, action] = { review: ['Start review', 'start-review'], task: ['Start a 3-minute roleplay', 'go-speak'], save: ['Add an expression', 'go-add'] }[next] || ['Practice more', 'go-speak'];
			setList($('today-actions'), `${next}:${s.loading}`, () => [button(label, action, { class: next ? 'primary' : 'ghost', disabled: s.loading })]);
			ui.lastCard = '';
			return;
		}
		const r = s.review, key = `${r.index}:${card.id}`;
		if (key !== ui.lastCard) {
			ui.lastCard = key;
			$('answer').value = '';
			if (ui.tab === 'today') $('answer').focus();
		}
		text('review-progress', `Card ${r.index + 1} of ${r.queue.length}`);
		text('flash-kind', KIND_LABEL[card.kind]);
		text('flash-meaning', card.meaningZh || card.note || 'What is the expression?');
		text('flash-cloze', card.cloze || Core.maskTerm(card.example, card.term));
		$('answer').disabled = r.revealed || !s.attached;
		show('check', !r.revealed);
		show('flash-back', r.revealed);
		show('rate', r.revealed);
		const verdict = !r.answer.trim() ? 'Here is the answer' : { remembered: 'Exactly right', fuzzy: 'Close' }[r.verdict] || 'Not quite';
		setList($('flash-back'), `${key}:${r.revealed}`, () => (r.revealed ? [h('p', { class: 'verdict', 'data-v': r.verdict, text: verdict }),
			h('p', { class: 'term' }, card.term, ' ', sayButtons(card.term)), details(card)] : []));
		for (const b of $('rate').querySelectorAll('button')) b.classList.toggle('primary', b.dataset.rating === r.verdict);
	}

	function renderPractice(s) {
		const { practice, scenarioId, duration, mode } = s.prefs;
		for (const seg of app.querySelectorAll('[data-action="practice"]')) seg.setAttribute('aria-pressed', String(seg.dataset.practice === practice));
		show('speak', practice === 'speak');
		show('write', practice === 'write');

		const select = $('scenario');
		if (!select.options.length) select.append(...Core.SCENARIOS.map((sc) => h('option', { value: sc.id, text: sc.title })), h('option', { value: Core.CUSTOM_SCENARIO, text: 'Your own scenario…' }));
		if (select.value !== scenarioId) select.value = scenarioId;
		const custom = scenarioId === Core.CUSTOM_SCENARIO;
		show('custom-wrap', custom);
		if (custom && doc.activeElement !== $('custom-scenario')) $('custom-scenario').value = s.prefs.custom;
		text('scenario-goal', custom ? '' : `Goal: ${Core.resolveScenario(scenarioId).goal}`);
		// Radios are built once and updated in place, so the focused radio survives every render.
		setList($('durations'), 'built', () => Core.DURATIONS.map((m) =>
			h('label', null, h('input', { type: 'radio', name: 'duration', value: String(m) }), `${m} min`)));
		for (const input of $('durations').querySelectorAll('input')) input.checked = Number(input.value) === duration;
		const modes = ctl.speakModes();
		setList($('modes'), 'built', () => modes.map((m) => h('label', null,
			h('input', { type: 'radio', name: 'mode', value: m.id }),
			h('span', { class: 'mode-text' }, h('strong', { text: m.label }), h('small')))));
		for (const label of $('modes').children) {
			const input = label.querySelector('input'), m = modes.find((x) => x.id === input.value);
			Object.assign(input, { checked: m.id === mode, disabled: !m.available || !s.attached });
			label.dataset.disabled = String(!m.available);
			label.querySelector('small').textContent = m.detail;
		}
		const live = mode === 'gpt-live', cost = (duration * Core.GPT_LIVE_USD_PER_MIN).toFixed(2);
		show('cost-notice', live);
		text('cost-notice', live ? `GPT Live costs $${Core.GPT_LIVE_USD_PER_MIN.toFixed(2)}/min. This session stops at ${duration} min or $${cost}, whichever comes first.` : '');
		text('start-speak', mode === 'text' ? 'Start roleplay' : live ? `Start GPT Live (up to $${cost})` : 'Start speaking');

		const talk = s.speak;
		show('speak-setup', !talk);
		show('speak-live', Boolean(talk));
		if (talk) {
			const left = Math.ceil(ctl.minutesLeft(talk));
			text('speak-meta', `${talk.scenario.title} · ${modes.find((m) => m.id === talk.mode).label} · ${left > 0 ? `${left} min left` : "Time's up. End when you're ready."}`);
			setList($('turns'), `${talk.id}:${talk.seq}:${talk.busy}`, () => [
				talk.turns.map((t) => h('li', { 'data-role': t.role }, h('span', { class: 'who', text: t.role === 'user' ? 'You' : 'Partner' }),
					t.text, t.role === 'assistant' && h('span', null, ' ', sayButtons(t.text)))),
				talk.busy && h('li', { 'data-role': 'assistant', class: 'hint', text: '…' })]);
			show('reply-form', talk.mode === 'text');
			$('send').disabled = talk.busy || !s.attached;
		}
		const fb = s.feedback;
		show('feedback', Boolean(fb));
		if (fb) setList($('feedback-list'), JSON.stringify([fb.busy, fb.summary, fb.items]), () => (fb.busy
			? [h('li', { class: 'hint', text: 'Looking over what you said…' })]
			: [fb.summary && h('li', { text: fb.summary }),
				fb.items.map((item, i) => h('li', null, change(item), item.why && h('p', { class: 'hint', text: item.why }),
					h('div', { class: 'card-actions' }, saveButton(item, 'save-feedback', i), sayButtons(item.to)))),
			]));

		$('tone').value = s.prefs.tone;
		$('polish').disabled = s.write.busy || !s.attached;
		text('polish', s.write.busy ? 'Polishing…' : 'Polish');
		text('draft-count', `${$('draft').value.length} / 2000`);
		const result = s.write.result;
		show('write-result', Boolean(result));
		if (!result) return;
		text('rewrite', result.rewrite || 'See the changes below.');
		show('rewrite-actions', Boolean(result.rewrite)); // nothing to insert or play without a rewrite
		for (const b of $('rewrite-actions').querySelectorAll('button')) b.disabled = !result.rewrite || !s.attached;
		app.querySelector('[data-action="say-rewrite"]').dataset.text = result.rewrite;
		setList($('suggestions'), JSON.stringify(result), () => result.items.map((item, i) => h('li', null,
			h('div', { class: 'head' }, h('strong', { text: item.to }), h('span', { class: 'tag', text: 'Suggestion' })),
			change(item),
			!item.matched && h('p', { class: 'unmatched', text: 'Not found word for word in your draft.' }),
			item.why && h('p', { text: item.why }),
			details({ ipa: item.ipa, stress: item.stress, example: item.example, collocations: item.collocation ? [item.collocation] : [] }),
			h('div', { class: 'card-actions' }, saveButton(item, 'save-suggestion', i), sayButtons(item.to)))));
	}

	function renderNotebook(s) {
		const filters = { query: $('search').value, kind: $('filter-kind').value, due: $('filter-due').value };
		const list = ctl.filter(filters), total = ctl.cards().length, shown = list.slice(0, ui.limit);
		text('nb-count', s.loading ? 'Loading…' : total
			? `${total} card${total === 1 ? '' : 's'} · ${ctl.dueCount()} in today's review${list.length !== total ? ` · ${list.length} match` : ''}`
			: 'No cards yet. Add one or pull from this chat.');
		show('nb-more', list.length > shown.length);
		setList($('nb-list'), JSON.stringify([s.cardsVersion, filters, ui.limit, ui.confirmDelete, s.today]), () => shown.map((card) => {
			const confirming = ui.confirmDelete === card.id;
			const due = card.dueOn && card.dueOn <= s.today ? 'due today' : card.dueOn ? `next ${card.dueOn}` : 'new';
			return h('li', null,
				h('div', { class: 'head' }, h('strong', { text: card.term }), h('span', { class: 'tag', text: `${KIND_LABEL[card.kind]} · ${due}` })),
				card.cloze && h('p', { class: 'hint', text: card.cloze }),
				details(card),
				h('div', { class: 'card-actions' }, sayButtons(card.term),
					button('Edit', 'edit', { class: 'small', 'data-id': card.id }),
					button(confirming ? 'Confirm delete' : 'Delete', 'delete', { class: confirming ? 'small danger' : 'small', 'data-id': card.id }),
					button('Ask in Chat', 'ask', { class: 'small', 'data-id': card.id })));
		}));
		$('add-toggle').setAttribute('aria-expanded', String(!$('card-form').hidden));
		$('f-ai').disabled = Boolean(s.busy.fill) || !s.attached;
		text('f-ai', s.busy.fill ? 'Filling…' : 'AI Fill');
		const pull = s.pull;
		show('pull-box', Boolean(pull));
		if (pull) setList($('pull-list'), JSON.stringify(pull), () => (pull.busy ? [h('li', { class: 'hint', text: 'Reading this chat…' })]
			: pull.items.map((item, i) => h('li', null, h('label', null,
				h('input', { type: 'checkbox', 'data-index': i, checked: item.selected, disabled: item.exists }),
				h('strong', { text: item.term }),
				h('small', { text: [KIND_LABEL[item.kind], item.meaningZh].filter(Boolean).join(' · ') }),
				h('small', { text: item.exists ? 'Already in your Notebook' : item.example || item.note }))))));
	}

	// inline Notebook form (no modal)
	function readForm() {
		const input = { id: ui.editing || undefined };
		for (const [key, id] of Object.entries(FIELDS)) input[key] = $(id).value;
		return input;
	}
	function fillForm(values, overwrite) {
		for (const [key, id] of Object.entries(FIELDS)) {
			const value = Array.isArray(values[key]) ? values[key].join(', ') : values[key];
			if (value != null && (overwrite || !$(id).value.trim() || key === 'kind' || key === 'register')) $(id).value = value;
		}
	}
	/** Tells the host this frame holds unsaved input (an edited card form or an unpolished draft). */
	function syncDirty() {
		const draft = $('draft').value;
		const dirty = Boolean(ui.formDirty || (draft.trim() && draft !== ui.polished));
		if (dirty === ui.dirty) return;
		ui.dirty = dirty;
		Core.ignore(api?.ui?.setDirty?.(dirty));
	}
	function resetForm(card, visible) {
		ui.formSeq++;
		ui.editing = card ? card.id : null;
		ui.formDirty = false;
		$('card-form').reset();
		if (card) fillForm(card, true);
		show('card-form', visible);
		syncDirty();
	}
	function openForm(card) {
		resetForm(card, true);
		text('form-title', card ? 'Edit expression' : 'Add expression');
		$('f-term').focus();
		rerender();
	}
	function closeForm() {
		resetForm(null, false);
		rerender();
	}

	// events: delegated listeners, no inline handlers
	const setTab = (tab) => { ui.tab = tab; rerender(); };
	const toPractice = (practice) => { ctl.setPrefs({ practice }); setTab('practice'); };
	const actions = {
		tab: (t) => setTab(t.dataset.tab),
		status: () => ctl.runStatusAction(),
		resume: () => {
			const cap = ctl.resumeCap();
			if (cap && !cap.exhausted && !ui.confirmResume) return void ((ui.confirmResume = true), rerender());
			ui.confirmResume = false;
			toPractice('speak');
			return ctl.resumeSession(cap && !cap.exhausted ? { minutes: cap.minutes, costUsd: cap.costUsd } : undefined);
		},
		'finish-resume': () => { toPractice('speak'); return ctl.finishResume(); },
		'start-review': () => ctl.startReview(),
		'end-review': () => ctl.endReview(),
		rate: (t) => ctl.rate(t.dataset.rating),
		'go-speak': () => toPractice('speak'),
		'go-write': () => { toPractice('write'); $('draft').focus(); },
		'go-add': () => { setTab('notebook'); openForm(null); },
		practice: (t) => ctl.setPrefs({ practice: t.dataset.practice }),
		'start-speak': () => ctl.startSpeaking(),
		'end-speak': () => ctl.endSpeaking(),
		'save-feedback': (t) => ctl.saveFeedback(Number(t.dataset.index)),
		'insert-rewrite': () => ctl.insertRewrite(),
		'say-rewrite': (t) => ctl.speak(t.dataset.text),
		'save-suggestion': (t) => ctl.saveSuggestion(Number(t.dataset.index)),
		say: (t) => ctl.speak(t.dataset.text),
		'say-slow': (t) => ctl.speak(t.dataset.text, true),
		'new-card': () => ($('card-form').hidden || ui.editing ? openForm(null) : closeForm()),
		'cancel-card': () => closeForm(),
		'ai-fill': async () => {
			const seq = ui.formSeq, result = await ctl.aiFill(readForm());
			if (seq !== ui.formSeq) return; // the form closed or switched cards while AI Fill ran
			if (result?.fields) {
				fillForm(result.fields, false);
				ui.formDirty = true;
				syncDirty();
			}
			if (result?.saved) closeForm();
		},
		pull: () => ctl.pullFromChat(),
		'close-pull': () => ctl.closePull(),
		'save-pulled': () => ctl.savePulled([...$('pull-list').querySelectorAll('input:checked:not(:disabled)')].map((box) => Number(box.dataset.index))),
		edit: (t) => { const card = ctl.getCard(t.dataset.id); if (card) openForm(card); },
		delete: (t) => {
			if (ui.confirmDelete !== t.dataset.id) return void ((ui.confirmDelete = t.dataset.id), rerender());
			if (ui.editing === t.dataset.id) closeForm();
			return ctl.deleteCard(t.dataset.id);
		},
		ask: (t) => ctl.askInChat(t.dataset.id),
		more: () => { ui.limit += 100; rerender(); },
	};
	app.addEventListener('click', (event) => {
		const target = event.target.closest?.('[data-action]');
		const run = target && !target.disabled && app.contains(target) && actions[target.dataset.action];
		if (!run) return;
		Core.ignore(run(target));
	});
	const on = (id, type, handler) => $(id).addEventListener(type, handler);
	// The Mod frame is sandboxed without allow-forms, so browsers never fire `submit`: run forms from the submit
	// button's click and from Enter in single-line inputs instead.
	const onSubmit = (id, handler) => {
		const form = $(id), run = (event) => { event.preventDefault(); Core.ignore(handler()); };
		form.addEventListener('submit', (event) => event.preventDefault());
		form.querySelector('[type="submit"]').addEventListener('click', run);
		form.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && !event.isComposing && event.target.tagName === 'INPUT') run(event);
		});
	};
	// Clear the box as soon as the turn is accepted, so text typed while the reply loads is kept.
	const sendReply = () => {
		const sent = ctl.sendRoleplay($('reply').value);
		if (sent) $('reply').value = '';
		return sent;
	};
	onSubmit('answer-form', () => ctl.checkAnswer($('answer').value));
	onSubmit('reply-form', sendReply);
	onSubmit('write-form', async () => {
		const draft = $('draft').value;
		if (await ctl.polish(draft, $('tone').value)) ui.polished = draft;
		syncDirty();
	});
	onSubmit('card-form', async () => {
		const seq = ui.formSeq;
		if (await ctl.saveCard(readForm(), ui.editing) && seq === ui.formSeq) closeForm();
	});
	on('card-form', 'input', () => { ui.formDirty = true; syncDirty(); });
	app.querySelector('[role="tablist"]').addEventListener('keydown', (event) => {
		const at = TABS.indexOf(ui.tab), n = TABS.length;
		const next = { ArrowRight: (at + 1) % n, ArrowLeft: (at + n - 1) % n, Home: 0, End: n - 1 }[event.key];
		if (next == null) return;
		event.preventDefault();
		setTab(TABS[next]);
		$(`tab-${TABS[next]}`).focus();
	});
	on('reply', 'keydown', (event) => {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		Core.ignore(sendReply());
	});
	on('scenario', 'change', () => ctl.setPrefs({ scenarioId: $('scenario').value }));
	on('custom-scenario', 'change', () => ctl.setPrefs({ custom: $('custom-scenario').value }));
	on('durations', 'change', (event) => ctl.setPrefs({ duration: Number(event.target.value) }));
	on('modes', 'change', (event) => ctl.setPrefs({ mode: event.target.value }));
	on('tone', 'change', () => ctl.setPrefs({ tone: $('tone').value }));
	on('draft', 'input', () => { text('draft-count', `${$('draft').value.length} / 2000`); syncDirty(); });
	for (const id of ['search', 'filter-kind', 'filter-due']) on(id, 'input', () => { ui.limit = 100; rerender(); });

	ctl.subscribe(render);
	if (typeof api?.on === 'function') api.on('theme', applyTheme);
	if (typeof api?.host?.info === 'function') Core.ignore(api.host.info().then(applyTheme));
	rerender();
	return { controller: ctl, ready: ctl.start(), render: rerender, destroy: ctl.destroy };
}

root.mountEnglishCoach = mountEnglishCoach;
if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.pugport) mountEnglishCoach(document, window.pugport);
})(globalThis);
