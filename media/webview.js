// @ts-check
(() => {
	// @ts-ignore acquireVsCodeApi is injected by VS Code
	const vscode = acquireVsCodeApi();
	const timeline = /** @type {HTMLElement} */ (document.getElementById("timeline"));
	const task = /** @type {HTMLTextAreaElement} */ (document.getElementById("task"));
	const sendBtn = /** @type {HTMLButtonElement} */ (document.getElementById("send"));
	const stopBtn = /** @type {HTMLButtonElement} */ (document.getElementById("stop"));
	const attachBtn = /** @type {HTMLButtonElement} */ (document.getElementById("attach"));
	const cloudStatus = /** @type {HTMLElement} */ (document.getElementById("cloudstatus"));
	const mentionBtn = /** @type {HTMLButtonElement} */ (document.getElementById("mention"));
	const modeBtn = /** @type {HTMLButtonElement} */ (document.getElementById("mode"));
	const modelBtn = /** @type {HTMLButtonElement} */ (document.getElementById("model"));
	const modeLabel = /** @type {HTMLElement} */ (document.getElementById("mode-label"));
	const engineBtn = /** @type {HTMLButtonElement} */ (document.getElementById("engine"));
	const harnessBtn = /** @type {HTMLButtonElement} */ (document.getElementById("harness-toggle"));
	const modelLabel = /** @type {HTMLElement} */ (document.getElementById("model-label"));
	const status = /** @type {HTMLElement} */ (document.getElementById("status"));
	const tokchip = /** @type {HTMLElement} */ (document.getElementById("tokchip"));
	const menu = /** @type {HTMLElement} */ (document.getElementById("menu"));
	const authBanner = /** @type {HTMLElement} */ (document.getElementById("authbanner"));
	const authSignIn = /** @type {HTMLButtonElement} */ (document.getElementById("auth-signin"));
	const authDismiss = /** @type {HTMLButtonElement} */ (document.getElementById("auth-dismiss"));
	const tabList = /** @type {HTMLElement} */ (document.getElementById("tab-list"));
	const tabNew = /** @type {HTMLButtonElement} */ (document.getElementById("tab-new"));
	const tabPrev = /** @type {HTMLButtonElement} */ (document.getElementById("tab-prev"));
	const tabRight = /** @type {HTMLButtonElement} */ (document.getElementById("tab-right"));
	const attachmentPreviews = /** @type {HTMLElement} */ (document.getElementById("attachment-previews"));
	const activity = /** @type {HTMLButtonElement} */ (document.getElementById("activity"));
	const contextPopover = /** @type {HTMLElement} */ (document.getElementById("context-popover"));
	const phaseEl = /** @type {HTMLElement} */ (document.getElementById("phase"));
	const phaseText = /** @type {HTMLElement} */ (document.getElementById("phase-text"));
	/** @type {Map<string, HTMLElement>} */
	const tools = new Map();
	/** @type {Map<string, HTMLElement>} */
	const attachments = new Map();
	/** @type {any} */ let openToolCard = null;
	let usage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalCost: 0,
		iteration: 0,
		contextMsgs: 0,
		contextBudget: 0,
		requestTokens: 0,
		turnOutputTokens: 0,
	};
	let startedAt = 0;

	const persisted = vscode.getState() || {};
	/** @type {string} */
	let mode = persisted.mode || "code";
	const ENGINES = ["auto", "cline", "responses", "conversations", "chat"];
	const AUTONOMIES = ["auto", "l0-supervised", "l1-scaffolded", "l2-guided", "l3-autonomous"];
	const AUTONOMY_LABELS = {
		auto: "Autonomy: auto",
		"l0-supervised": "L0 supervised",
		"l1-scaffolded": "L1 scaffolded",
		"l2-guided": "L2 guided",
		"l3-autonomous": "L3 autonomous",
	};
	const AUTONOMY_DESCS = {
		auto: "Use the provider profile, measured model default, or global default",
		"l0-supervised": "Maximum harness handholding and enforcement",
		"l1-scaffolded": "Harness-planned board with scaffolding gates",
		"l2-guided": "Model-led planning with managed board and advisory scaffolding",
		"l3-autonomous": "Model-owned planning/board; safety and audit remain mandatory",
	};
	// Legacy picks migrate: the old "openai" auto-transport is just "auto" now.
	let engine = persisted.engine === "openai" ? "auto" : ENGINES.includes(persisted.engine) ? persisted.engine : "auto";
	let autonomy = AUTONOMIES.includes(persisted.autonomy) ? persisted.autonomy : "auto";
	// API shapes the active provider serves (host-computed matrix). Empty = unknown, offer everything.
	let supportedShapes = [];
	/** @type {string} */
	// The composer pick (modelId + modelProfile) is host state only — never restored
	// from webview storage, so a stale id can't pair with the wrong provider.
	let modelId = "";
	/** @type {import("../src/config").ModelOption[]} */
	let models = persisted.models || [];
	/** Per-provider catalogs from the host; `models` stays the active profile's flat list. @type {{profile: string, active?: boolean, models: any[]}[]} */
	let groups = [];
	let modelProfile = "";
	let providerFilter = "";
	/** @type {any[]} */
	let recentModels = persisted.recentModels || [];
	/** @type {{name: string, title: string}[]} */
	let sessionTabs = [];
	/** @type {{name: string, title: string}[]} */
	let moreTabs = [];
	let activeSession = "";
	// Drafts are per-session — switching sessions swaps the composer text.
	/** @type {Record<string, string>} */
	const drafts = persisted.drafts || {};

	const MODES = [
		{ id: "code", label: "Code", desc: "Write and edit code" },
		{ id: "smart", label: "Smart", desc: "Auto-approve actions the model judges safe" },
		{ id: "ask", label: "Ask", desc: "Answer questions without code changes" },
		{ id: "plan", label: "Plan", desc: "Plan changes before implementing" },
		{ id: "bypass", label: "Bypass Permissions", desc: "Auto-approve all tool calls" },
	];

	const persist = () => {
		drafts[activeSession] = task.value;
		vscode.setState({ mode, engine, autonomy, models, recentModels, drafts, authDismissed, cloudEnv, showHarness });
	};

	// Harness comments (the "kronyx plan —" lines and the debug board) are noise
	// for a clean read — the toggle shows/hides them live in the timeline.
	let showHarness = persisted.showHarness !== false;
	const applyHarness = () => {
		document.body.classList.toggle("hide-harness", !showHarness);
		harnessBtn.classList.toggle("active", showHarness);
		harnessBtn.title = showHarness ? "Hide harness comments" : "Show harness comments (kronyx plan lines)";
	};
	harnessBtn.addEventListener("click", () => {
		showHarness = !showHarness;
		applyHarness();
		persist();
	});
	applyHarness();

	let cloudEnv = persisted.cloudEnv === true;

	const persistedAuth = persisted.authDismissed === true;
	let authDismissed = persistedAuth;
	/** @type {any} */ let signedIn = undefined;
	const refreshAuthBanner = () => {
		authBanner.hidden = signedIn !== false || authDismissed;
	};
	authSignIn.addEventListener("click", () => vscode.postMessage({ type: "signIn" }));
	authDismiss.addEventListener("click", () => {
		authDismissed = true;
		refreshAuthBanner();
		persist();
	});
	refreshAuthBanner();

	const el = (/** @type {any} */ tag = undefined, /** @type {any} */ cls = undefined, /** @type {any} */ text = undefined) => {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		if (text !== undefined) node.textContent = text;
		return node;
	};

	const renderTabs = () => {
		tabList.innerHTML = "";
		const labels = sessionTabs.map((s) => s.title || s.name);
		const makeChip = (/** @type {any} */ s = undefined, /** @type {any} */ active = undefined) => {
			const label = s.title || s.name;
			// Disambiguate same-title sessions with the stored session name.
			const text = labels.indexOf(label) !== labels.lastIndexOf(label) && s.title !== s.name ? `${label} · ${s.name}` : label;
			const chip = el("button", "tab" + (active ? " active" : ""));
			// Label truncates in its own span — text-overflow on the chip itself
			// clipped the close × right out of truncated chips.
			chip.appendChild(el("span", "tab-label", text));
			chip.title = s.name;
			chip.addEventListener("click", () => {
				if (s.name !== activeSession) vscode.postMessage({ type: "switchSession", name: s.name });
			});
			const close = el("span", "tab-close", "×");
			close.title = "Close session tab";
			close.addEventListener("click", (/** @type {any} */ e = undefined) => {
				e.stopPropagation();
				vscode.postMessage({ type: "closeSession", name: s.name });
			});
			chip.appendChild(close);
			return chip;
		};
		// Tabs keep a stable left-to-right order; selection only changes which
		// chip is active, never its position.
		for (const s of sessionTabs) tabList.appendChild(makeChip(s, s.name === activeSession));
		// Scroll the active chip into view; offer "»" when tabs overflow to the right.
		const activeChip = tabList.querySelector(".tab.active");
		if (activeChip) activeChip.scrollIntoView({ block: "nearest", inline: "nearest" });
		tabRight.hidden = tabList.scrollWidth - tabList.scrollLeft <= tabList.clientWidth + 1;
	};
	tabRight.addEventListener("click", () => {
		tabList.scrollTo({ left: tabList.scrollWidth, behavior: "smooth" });
		tabRight.hidden = true;
	});
	tabList.addEventListener("scroll", () => {
		tabRight.hidden = tabList.scrollWidth - tabList.scrollLeft <= tabList.clientWidth + 1;
	});
	tabNew.addEventListener("click", () => vscode.postMessage({ type: "newSession" }));
	window.addEventListener("resize", renderTabs);
	tabPrev.addEventListener("click", () => {
		const item = (/** @type {any} */ s = undefined) => ({
			label: s.title || s.name,
			desc: s.title && s.title !== s.name ? s.name : undefined,
			checked: s.name === activeSession,
			onPick: () => {
				if (s.name !== activeSession) vscode.postMessage({ type: "switchSession", name: s.name });
			},
		});
		openMenu(tabPrev, {
			below: true,
			items: sessionTabs.length || moreTabs.length
				? [...sessionTabs.map(item), ...(moreTabs.length ? [{ header: "More sessions" }, ...moreTabs.map(item)] : [])]
				: [{ label: "No sessions yet", disabled: true }],
		});
	});

	// ---------- markdown ----------
	const sanitizeMd = (/** @type {any} */ html = undefined) => html.replace(/<(script|style|iframe|object|embed|form)[\s\S]*?<\/\1>/gi, "");
	let lastAssistantText = "";

	const renderMd = (/** @type {any} */ text = undefined) => {
		const d = el("div", "md");
		if (typeof /** @type {any} */ (globalThis).marked === "undefined") {
			d.textContent = text;
			return d;
		}
		d.innerHTML = sanitizeMd(/** @type {any} */ (globalThis).marked.parse(text));
		for (const pre of d.querySelectorAll("pre")) {
			const wrap = el("div", "code-wrap");
			const bar = el("div", "code-bar");
			const lang = pre.querySelector("code")?.className.replace(/^(language-|hljs)/, "").trim();
			bar.appendChild(el("span", "code-lang", lang || "code"));
			const copy = el("button", "code-copy", "Copy");
			copy.addEventListener("click", () => {
				void navigator.clipboard.writeText(pre.textContent || "");
				copy.textContent = "✓";
				setTimeout(() => (copy.textContent = "Copy"), 1200);
			});
			bar.appendChild(copy);
			pre.parentNode.insertBefore(wrap, pre);
			wrap.appendChild(bar);
			wrap.appendChild(pre);
		}
		return d;
	};

	// ---------- scroll ----------
	const atBottom = () => timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight - 40;
	const jumpBtn = el("button", "jump-latest", "↓ Latest");
	jumpBtn.hidden = true;
	jumpBtn.addEventListener("click", () => {
		timeline.scrollTop = timeline.scrollHeight;
		jumpBtn.hidden = true;
	});
	document.body.appendChild(jumpBtn);

	const scrollMaybe = (/** @type {any} */ force = undefined) => {
		if (force || atBottom()) {
			timeline.scrollTop = timeline.scrollHeight;
			jumpBtn.hidden = true;
		} else {
			jumpBtn.hidden = false;
		}
	};

	/** @type {any} */ let runGroup = null;
	let groupStartedAt = 0;
	/** The current run's top-level section — bubble, worked group and result
	 *  card all live inside it so nothing escapes into a sibling run's area. */
	/** @type {any} */ let runEl = null;
	/** @type {any} */
	/** @type {any} */
	let boardEl = null;
	/** The run's progress strip: which task of the plan is up, kept in view while the work scrolls by. */
	/** @type {any} */ let stripEl = null;
	let stripNow = "";
	let boardSig = "";
	/** True once the current run has emitted a board — stats read it, so a
	 *  plan-reuse run doesn't inherit the previous run's blocked counts. */
	let boardActive = false;
	const boardTasks = new Map();
	/** Control-plane / harness-owned calls — they render as "kronyx plan —"
	 * comment lines (toggleable), never as operation cards. */
	const HARNESS_TOOLS = new Set(["task_create", "task_replace", "task_update", "task_remove", "task_step_add", "task_step_update", "update_progress", "log_slice", "recall_context", "use_tool", "read_plan", "finish"]);
	/** callId → {name, ok} for every tool card in the session — feeds the board
	 *  tree's compact call rows and the off-plan feed badges. */
	const callInfo = new Map();
	/** callId → "t1/s2" tentative attribution while a step is in progress. The
	 *  step's callIds (from step.updated) are authoritative once locked. */
	const callGuess = new Map();
	/** Call ids belonging to the current run — tools persists across runs for
	 *  jump-to-card, but off-plan/attribution is per-run like the board. */
	const runCalls = new Set();
	/** "tN/sM" of the in-progress step calls tentatively serve. */
	/** @type {any} */ let liveAnchor = null;
	/** callId → "t1/s2" locked attribution, rebuilt from step.callIds each board. */
	const attributed = new Map();
	/** Rebuild the locked call→step map from the latest board snapshot. */
	const rebuildAttribution = () => {
		attributed.clear();
		for (const t of boardTasks.values())
			for (const s of t.steps || []) for (const cid of s.callIds || []) attributed.set(cid, `${t.id}/${s.id}`);
		// Locked ids win — drop guesses the board now confirms.
		for (const [cid, ref] of [...callGuess]) if (attributed.get(cid) === ref) callGuess.delete(cid);
		// The in-progress step is what new calls tentatively serve.
		liveAnchor = null;
		for (const t of boardTasks.values()) {
			const s = (t.steps || []).find((/** @type {any} */ x = undefined) => x.status === "in_progress");
			if (t.status === "in_progress" && s) liveAnchor = `${t.id}/${s.id}`;
		}
	};
	/** A compact call row inside a board step; click jumps to the feed card. */
	const callRow = (/** @type {any} */ cid = undefined, /** @type {any} */ tentative = undefined) => {
		const info = callInfo.get(cid) || {};
		const row = el("li", `call-row${tentative ? " tentative" : ""}${info.ok === false ? " failed" : ""}`);
		const [icon, verb] = toolVerb(info.name || "?");
		row.appendChild(el("span", "tool-icon", icon));
		row.appendChild(el("span", "call-verb", verb));
		row.appendChild(el("span", `call-ok${info.ok === undefined ? "" : info.ok ? " ok" : " err"}`, info.ok === undefined ? "…" : info.ok ? "✓" : "✗"));
		row.title = `${info.name || cid} — click to jump to the call`;
		row.addEventListener("click", (/** @type {any} */ e = undefined) => {
			e.stopPropagation();
			tools.get(cid)?.scrollIntoView({ block: "center", behavior: "smooth" });
		});
		return row;
	};
	/** Step chips on cited calls, off-plan badges on finished-but-uncited ones. */
	const markCards = () => {
		for (const [cid, card] of tools) {
			card.querySelectorAll(".step-chip, .off-plan").forEach((n) => n.remove());
			const info = callInfo.get(cid);
			if (!info || /^task_/.test(info.name) || info.name === "log_slice") continue;
			const head = card.querySelector(":scope > summary, :scope > .diff-editor-head");
			if (!head) continue;
			const ref = attributed.get(cid) ?? callGuess.get(cid);
			if (ref) {
				const stepId = ref.split("/")[1];
				const chip = el("span", `ref-chip step-chip${attributed.has(cid) ? "" : " tentative"}`, clip(stepId, 8));
				chip.title = `${ref} · ${stepText(stepId)}`;
				head.appendChild(chip);
			} else if (info.ok !== undefined && boardActive && runCalls.has(cid)) {
				const badge = el("span", "off-plan", "off-plan");
				badge.title = "No plan step cited this call";
				head.appendChild(badge);
			}
		}
	};
	/** @type {any} */
	let progressEl = null;
	/** Newest plan doc this session produced — the result card links back to it. */
	let lastPlanPath = "";
	/** @type {any} */ let lastCompactEl = null;
	let groupStats = { added: 0, removed: 0, files: new Set() };
	/** @type {any} */ let streamMsg = null;
	let streamText = "";
	/** @type {any} */ let streamReasoning = null;
	let reasoningText = "";
	let lastReasoningNorm = "";
	/** @type {any} */ let thoughts = null;
	let lastVerb = "";

	const setEmptyMode = (/** @type {any} */ empty = undefined) => timeline.classList.toggle("is-empty", empty);

	/** The resolved edit card currently expanded — the next element that lands
	 * folds it to its one-line summary (one expanded thing at a time). */
	/** @type {any} */ let openEditorCard = null;
	const add = (/** @type {any} */ node = undefined, /** @type {boolean} */ transient = false) => {
		setEmptyMode(false);
		timeline.querySelector(".empty")?.remove();
		if (runGroup && !runGroup.isConnected) runGroup = null;
		if (runEl && !runEl.isConnected) runEl = null;
		// Work goes into the run's open group; run-level cards go into the run's
		// section; only content outside any run reaches the bare timeline.
		/** @type {any} */ const target = runGroup?.querySelector(".group-body") ?? runEl ?? timeline;
		target.appendChild(node);
		// Transient nodes (the streaming text bubble) don't exist on replay —
		// letting them fold the open card would make live paint differ from it.
		if (!transient) {
			if (openEditorCard && node !== openEditorCard && openEditorCard.open) openEditorCard.open = false;
			if (node !== openEditorCard) openEditorCard = null;
		}
		scrollMaybe(true);
		persist();
	};

	const startGroup = () => {
		const group = el("details", "run-group");
		group.open = true;
		const summary = el("summary");
		summary.appendChild(el("span", "twisty", "›"));
		summary.appendChild(el("span", "group-title", "Working..."));
		group.appendChild(summary);
		const body = el("div", "group-body");
		group.appendChild(body);
		groupStats = { added: 0, removed: 0, files: new Set() };
		lastReasoningNorm = "";
		groupStartedAt = Date.now();
		runGroup = group;
		streamMsg = null;
		streamText = "";
		streamReasoning = null;
		reasoningText = "";
		thoughts = null;
		timeline.querySelector(".empty")?.remove();
		(runEl ?? timeline).appendChild(group);
	};

	const fmtDur = (/** @type {any} */ secs = undefined) => {
		if (secs < 60) return `${secs}s`;
		const m = Math.floor(secs / 60), s = secs % 60;
		return s ? `${m}m ${s}s` : `${m}m`;
	};

	const updateGroupTitle = (/** @type {any} */ prefix = undefined) => {
		if (!runGroup) return;
		// Per-segment elapsed: each Working section times itself. The run's total
		// elapsed stays in the status line by the composer.
		const secs = groupStartedAt ? Math.round((Date.now() - groupStartedAt) / 1000) : 0;
		const diff = groupStats.added || groupStats.removed ? ` +${groupStats.added} −${groupStats.removed}` : "";
		const files = groupStats.files.size ? ` · ${groupStats.files.size} file${groupStats.files.size === 1 ? "" : "s"}` : "";
		// "Finished · worked for 45s" live, just "Finished" when no duration;
		// "Worked for 45s" live, "Worked" when the step took under a second.
		const title = secs > 0
			? `${prefix} ${fmtDur(secs)}`
			: prefix.replace(/ · worked for$/, "").replace(/\s+for$/, "");
		runGroup.querySelector(".group-title").textContent = `${title}${diff}${files}`;
	};

	// Ledger refs (t1, s3, s3–s4) render as small chips — the id stays terse and
	// the task/step it points at shows as a hover tooltip.
	const clip = (/** @type {any} */ s = undefined, /** @type {any} */ n = undefined) => (s.length > n ? `${s.slice(0, n)}…` : s);
	// ⓘ on a finished tool card: the exact input the model sent and the output the run got back, for auditing a
	// turn. Built lazily and capped, so a large read does not slow the chat.
	const IO_CAP = 60000;
	// One row per model call in the chat (live and replayed), keyed by turn: model-call opens it, model-reply
	// fills in the reply and the usage. The ⓘ pane shows exactly what was sent and what came back.
	// Calls run one at a time, so a reply belongs to the newest call row still waiting for one. Keying by turn
	// alone is wrong: the planner call and the first chat call are both turn 1.
	const modelRows = [];
	const ioText = (/** @type {any} */ v = undefined) => {
		const t = typeof v === "string" ? v : JSON.stringify(v ?? {}, null, 2);
		return t.length > IO_CAP ? `${t.slice(0, IO_CAP)}\n… (${t.length - IO_CAP} more characters not shown)` : t;
	};
	const attachIo = (/** @type {any} */ card = undefined, /** @type {any} */ input = undefined, /** @type {any} */ output = undefined, /** @type {any} */ ok = undefined) => {
		if (!card || card.dataset.io) return;
		card.dataset.io = "1";
		const summary = card.querySelector(":scope > summary") || card;
		const btn = el("button", "tool-io-btn", "ⓘ");
		btn.type = "button";
		btn.title = "Show the input sent and the output returned";
		btn.addEventListener("click", (/** @type {any} */ ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			let pane = card.querySelector(":scope > .tool-io");
			if (!pane) {
				pane = el("div", "tool-io");
				pane.appendChild(el("div", "tool-io-label", "Input"));
				pane.appendChild(el("pre", "io", ioText(input)));
				pane.appendChild(el("div", "tool-io-label", ok === false ? "Output (failed)" : "Output"));
				pane.appendChild(el("pre", "io", ioText(output ?? "")));
				card.appendChild(pane);
				card.open = true;
				return;
			}
			pane.hidden = !pane.hidden;
			if (!pane.hidden) card.open = true;
		});
		summary.appendChild(btn);
	};
	const stepText = (/** @type {any} */ id = undefined) => {
		for (const t of boardTasks.values()) {
			const s = (t.steps || []).find((/** @type {any} */ x = undefined) => x.id === id);
			if (s) return s.text;
		}
		return "";
	};
	// Reference extraction is map-driven, never shape-guessed: the matcher is
	// built from the board's own keys (longest-first, boundary-guarded), so any
	// id shape — hierarchical t6-s2, lettered s3a, whatever comes next — resolves
	// whole, and tokens absent from the board never match at all. Mirrors
	// buildRefMatcher in src/harness/core/refIndex.ts.
	const escapeRe = (/** @type {any} */ s = undefined) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const boardRefMatcher = () => {
		const keys = [...boardTasks.keys()];
		if (!keys.length) return null;
		keys.sort((a, b) => b.length - a.length || a.localeCompare(b));
		return new RegExp(`\\{[^{}\\s]{1,40}\\}|(?<![A-Za-z0-9-])(${keys.map(escapeRe).join("|")})(?![A-Za-z0-9-])`, "g");
	};
	const refTip = (/** @type {any} */ ref = undefined) =>
		ref[0] === "t"
			? boardTasks.get(ref)?.title
			: (ref.match(/s[\w-]*/g) || []).map(stepText).filter(Boolean).join(" / ");
	const refChip = (/** @type {any} */ ref = undefined, /** @type {any} */ braced = undefined) => {
		// Step ids repeat across tasks — a bare "s3" is just prose (AWS S3 says hi);
		// steps resolve only through explicit {s3} braces. Task ids are board-unique.
		if (!braced && ref[0] === "s") return document.createTextNode(ref);
		const tip = refTip(ref);
		// An unresolvable bare token isn't a ref — emit it as ordinary text.
		if (!tip && !braced) return document.createTextNode(ref);
		const chip = el("span", "ref-chip");
		// Ledger ids are internal — the chip shows the work's name, the id stays in the tooltip.
		chip.textContent = tip ? clip(tip, 32) : ref;
		if (tip) chip.title = `${ref} · ${tip}`;
		return chip;
	};
	/** Split text into text nodes and ref chips. */
	const refNodes = (/** @type {any} */ text = undefined) => {
		const re = boardRefMatcher();
		if (!re) return [document.createTextNode(text)];
		const nodes = [];
		let last = 0;
		for (const m of text.matchAll(re)) {
			const braced = m[0].startsWith("{");
			const id = braced ? m[0].slice(1, -1) : m[0];
			// Braced tokens count as refs only when id-shaped or a real key —
			// {author}/{timeout} are prose. Bare matches are board keys by
			// construction, so they always resolve.
			if (braced && !boardTasks.has(id) && !/^[ts]\d/.test(id) && !stepText(id)) continue;
			if (m.index > last) nodes.push(document.createTextNode(text.slice(last, m.index)));
			nodes.push(refChip(id, braced));
			last = m.index + m[0].length;
		}
		if (last === 0) return [document.createTextNode(text)];
		if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
		return nodes;
	};
	/** Wrap refs inside a rendered markdown tree; skips code and links. */
	const chipify = (/** @type {any} */ root = undefined) => {
		const probe = boardRefMatcher();
		if (!probe) return;
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
			acceptNode: (n) => {
				if (n.parentElement?.closest("code, pre, a")) return NodeFilter.FILTER_REJECT;
				probe.lastIndex = 0;
				return probe.test(n.nodeValue || "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
			},
		});
		const targets = [];
		while (walker.nextNode()) targets.push(walker.currentNode);
		for (const n of targets) {
			const frag = document.createDocumentFragment();
			for (const part of refNodes(n.nodeValue)) frag.appendChild(part);
			n.parentNode?.replaceChild(frag, n);
		}
	};

	// Inline `code` spans that spell a workspace file path open the file on click —
	// so "approve the plan at `.kronyx/plans/x.md`" is a link, not dead text.
	const PATH_EXT = /\.(md|ts|tsx|js|jsx|mjs|cjs|json|css|html|py|go|rs|toml|yaml|yml|txt|sh|sql|java|c|cc|cpp|h|hpp|rb|swift|kt|env|ini|cfg|xml|lock)$/i;
	const linkifyPaths = (/** @type {any} */ root = undefined) => {
		for (const code of root.querySelectorAll("code")) {
			if (code.closest("pre")) continue;
			const t = code.textContent.trim();
			if (t.length < 3 || t.length > 240 || /\s/.test(t)) continue;
			if (!t.includes("/") && !PATH_EXT.test(t)) continue;
			code.classList.add("file-link");
			code.title = `Open ${t}`;
			code.addEventListener("click", () => vscode.postMessage({ type: "openFile", path: t }));
		}
	};

	// First line of assistant text becomes a header line; the rest renders as markdown.
	const narrationNodes = (/** @type {any} */ rawText = undefined) => {
		const idx = rawText.indexOf("\n");
		const rawHead = (idx === -1 ? rawText : rawText.slice(0, idx)).trim();
		const head = rawHead.length > 140 ? rawHead.slice(0, 140) + "…" : rawHead || "…";
		const headEl = el("div", "narration-head");
		headEl.append(...refNodes(head));
		const nodes = [headEl];
		if (idx !== -1) {
			const body = rawText.slice(idx + 1).trim();
			if (body) {
				const md = renderMd(body);
				chipify(md);
				linkifyPaths(md);
				nodes.push(md);
			}
		}
		return nodes;
	};

	// Each reasoning segment gets its own inline collapsed section at the position it occurs.
	const newThoughtSegment = (/** @type {any} */ previewText = undefined) => {
		// Only the newest thoughts segment stays expanded; earlier ones collapse.
		runGroup?.querySelectorAll(".thoughts-group[open]").forEach((/** @type {any} */ t = undefined) => (t.open = false));
		thoughts = el("details", "thoughts-group dim");
		thoughts.open = true;
		const s = el("summary");
		s.appendChild(el("span", "twisty", "›"));
		s.appendChild(el("span", "tool-name", "Thoughts"));
		s.appendChild(el("span", "thought-preview", previewText || ""));
		thoughts.appendChild(s);
		add(thoughts);
		return thoughts;
	};

	const firstLine = (/** @type {any} */ text = undefined) => {
		const line = String(text).split("\n").find((l) => l.trim()) || "";
		return line.trim().length > 90 ? `${line.trim().slice(0, 90)}…` : line.trim();
	};

	const setThoughtPreview = (/** @type {any} */ text = undefined) => {
		/** @type {any} */ const p = thoughts?.querySelector(".thought-preview");
		if (p) p.textContent = firstLine(text);
	};

	const collapseEditCards = () => {
		runGroup?.querySelectorAll("details.diff-editor[data-state='done']").forEach((/** @type {any} */ d = undefined) => (d.open = false));
	};

	const collapseAux = () => {
		// Fold every inner details — batches, tool cards, thoughts — so the
		// collapsed group expands to one line per batch, not the open wall.
		runGroup?.querySelectorAll(".thoughts-group, details.step.tool").forEach((/** @type {any} */ t = undefined) => (t.open = false));
	};

	const closeGroup = (/** @type {any} */ label = undefined) => {
		if (!runGroup) return;
		collapseAux();
		collapseEditCards();
		updateGroupTitle(label);
		// The section stays open — every card inside is already a collapsed line,
		// so the run reads as a clean list of steps, not a folded blob.
		runGroup = null;
	};

	// Work events lazily open a segment; assistant text closes it — yielding
	// sequential "Worked for Xs" sections interleaved with messages.
	const ensureSegment = () => {
		// A session reset/reload wipes the timeline but leaves runGroup pointing
		// at a detached node — appends there are invisible (timeline can't scroll
		// to them). Re-anchor when the group is no longer in the document.
		if (runGroup && !runGroup.isConnected) runGroup = null;
		if (!runGroup) startGroup();
	};


	let runningNow = false;
	/** @type {{id:string, profile:string, contextWindow?:number} | undefined} */
	let runModel;
	const displayedModel = () => runningNow && runModel ? runModel : { id: modelId, profile: modelProfile };
	const catalogModel = () => {
		const { id, profile } = displayedModel();
		return groups.length && profile
			? groups.find((g) => g.profile === profile)?.models.find((m) => m.id === id)
			: models.find((m) => m.id === id);
	};
	/** Idle ms reported by the host's silent-hang watchdog; cleared by the next event. */
	let stalledIdle = 0;
	/** True from submit until the first event after run-started — the gap where
	 * the prompt sits with nothing rendered (model call in flight). */
	let awaitingFirst = false;
	const setPhase = (/** @type {any} */ label = undefined) => {
		phaseEl.hidden = !label;
		phaseText.textContent = label || "";
	};
	const refreshPhase = () => {
		if (permPending.size) return setPhase("Waiting for your approval…");
		if (!runningNow) return setPhase("");
		if (stalledIdle) return setPhase(`No activity for ${Math.round(stalledIdle / 60000)} min — the run may be stuck. Stop and resend if it doesn't move.`);
		if (awaitingFirst) return setPhase("Analyzing your request…");
		const busy = [...tools.values()].some((/** @type {any} */ c = undefined) => c.isConnected && c.classList?.contains("running"));
		if (busy) return setPhase(lastVerb || "Working…");
		return setPhase("Thinking…");
	};

	const setRunning = (/** @type {any} */ running = undefined) => {
		runningNow = running;
		modelBtn.disabled = running;
		if (running && menu.dataset.anchor === "model") closeMenu();
		refreshChips();
		sendBtn.hidden = running;
		stopBtn.hidden = !running;
		task.disabled = running;
		activity.classList.toggle("running", running);
		refreshPhase();
	};

	const fmt = (/** @type {any} */ n = undefined) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
	// Events are stamped at persist time; replayed ones keep their real clock
	// time instead of all showing the replay moment.
	const evTime = (/** @type {any} */ msg = undefined) =>
		new Date(typeof msg?.ts === "number" ? msg.ts : Date.now()).toLocaleTimeString([], {
			hour: "numeric",
			minute: "2-digit",
		});

	let statusText = "Idle";
	let elapsedTimer = 0;

	/** @type {any} */ const activityFill = document.getElementById("activity-fill");
	const RING_C = 2 * Math.PI * 6; // r=6 in the 16x16 activity svg
	const contextWindow = () => (runningNow && runModel?.contextWindow) || catalogModel()?.contextWindow || 0;
	const contextUsed = () => usage.requestTokens || usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;

	const updateActivityRing = () => {
		const ctx = contextWindow();
		const used = contextUsed();
		let frac = ctx > 0 ? Math.min(1, used / ctx) : 0;
		if (used > 0 && frac < 0.05) frac = 0.05; // keep a visible sliver once any tokens exist
		activityFill.style.strokeDasharray = `${RING_C}`;
		activityFill.style.strokeDashoffset = `${RING_C * (1 - frac)}`;
		activity.classList.toggle("warn", frac >= 0.7 && frac < 0.9);
		activity.classList.toggle("crit", frac >= 0.9);
		activity.classList.toggle("has-usage", used > 0);
		activity.title = ctx > 0
			? `Context ${(frac * 100).toFixed(0)}% — ${used.toLocaleString()} / ${ctx.toLocaleString()} tokens`
			: used > 0 ? `Context usage — ${used.toLocaleString()} tokens` : "Context usage";
		if (!contextPopover.hidden) renderContextPopover();
	};

	let contextPinned = false;
	let contextHideTimer = 0;

	const usageRow = (/** @type {any} */ label = undefined, /** @type {any} */ value = undefined) => {
		const row = el("div", "context-row");
		row.appendChild(el("span", "context-key", label));
		row.appendChild(el("span", "context-val", String(value)));
		return row;
	};

	const renderContextPopover = () => {
		contextPopover.innerHTML = "";
		const ctx = contextWindow();
		const used = contextUsed();
		const pct = ctx > 0 ? Math.min(100, Math.round((used / ctx) * 100)) : 0;
		const head = el("div", "context-head");
		head.appendChild(el("div", "context-title", ctx ? `${pct}% context used` : "Context usage"));
		head.appendChild(el("div", "context-sub", ctx ? `${used.toLocaleString()} of ${ctx.toLocaleString()} tokens` : `${used.toLocaleString()} tokens`));
		contextPopover.appendChild(head);
		const meter = el("div", "context-meter");
		const fill = el("span", "context-meter-fill");
		fill.style.width = `${Math.max(used > 0 ? 2 : 0, pct)}%`;
		if (pct >= 90) fill.classList.add("crit");
		else if (pct >= 70) fill.classList.add("warn");
		meter.appendChild(fill);
		contextPopover.appendChild(meter);
		const rows = el("div", "context-rows");
		if (usage.requestTokens) rows.appendChild(usageRow("Last request input", usage.requestTokens.toLocaleString()));
		rows.appendChild(usageRow("Input (run total)", usage.inputTokens.toLocaleString()));
		if (usage.cacheReadTokens) rows.appendChild(usageRow("Cached input", usage.cacheReadTokens.toLocaleString()));
		if (usage.cacheWriteTokens) rows.appendChild(usageRow("Cache write", usage.cacheWriteTokens.toLocaleString()));
		if (usage.outputTokens) rows.appendChild(usageRow("Output", usage.outputTokens.toLocaleString()));
		if (usage.reasoningTokens) rows.appendChild(usageRow("Reasoning", usage.reasoningTokens.toLocaleString()));
		if (usage.contextMsgs) rows.appendChild(usageRow("Messages", usage.contextMsgs.toLocaleString()));
		if (usage.iteration) rows.appendChild(usageRow("Iteration", usage.iteration.toLocaleString()));
		if (usage.contextBudget) rows.appendChild(usageRow("Compaction budget", usage.contextBudget.toLocaleString()));
		if (usage.totalCost) rows.appendChild(usageRow("Provider cost", `$${usage.totalCost < 0.01 ? usage.totalCost.toFixed(4) : usage.totalCost.toFixed(2)}`));
		contextPopover.appendChild(rows);
		contextPopover.appendChild(el("div", "context-note", "Values are provider-reported usage for this run."));
	};

	const showContextPopover = (/** @type {any} */ pinned = undefined) => {
		clearTimeout(contextHideTimer);
		contextPinned = pinned;
		renderContextPopover();
		contextPopover.hidden = false;
		activity.setAttribute("aria-expanded", "true");
		const rect = activity.getBoundingClientRect();
		const width = contextPopover.offsetWidth;
		contextPopover.style.left = `${Math.max(8, Math.min(rect.right - width, document.body.clientWidth - width - 8))}px`;
		contextPopover.style.bottom = `${document.body.clientHeight - rect.top + 8}px`;
		contextPopover.style.top = "auto";
	};

	const hideContextPopover = () => {
		contextPinned = false;
		contextPopover.hidden = true;
		activity.setAttribute("aria-expanded", "false");
	};

	const scheduleContextHide = () => {
		clearTimeout(contextHideTimer);
		contextHideTimer = setTimeout(() => {
			if (!contextPinned) hideContextPopover();
		}, 220);
	};

	activity.addEventListener("mouseenter", () => showContextPopover(contextPinned));
	activity.addEventListener("mouseleave", scheduleContextHide);
	activity.addEventListener("focus", () => showContextPopover(contextPinned));
	activity.addEventListener("blur", scheduleContextHide);
	activity.addEventListener("click", () => {
		if (!contextPopover.hidden && contextPinned) hideContextPopover();
		else showContextPopover(true);
	});
	contextPopover.addEventListener("mouseenter", () => clearTimeout(contextHideTimer));
	contextPopover.addEventListener("mouseleave", scheduleContextHide);
	document.addEventListener("mousedown", (e) => {
		if (!contextPopover.hidden && e.target instanceof Node && !contextPopover.contains(e.target) && e.target !== activity && !activity.contains(e.target)) {
			hideContextPopover();
		}
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") hideContextPopover();
	});

	const setStatus = (/** @type {any} */ text = undefined) => {
		statusText = text;
		const total = usage.inputTokens + usage.outputTokens;
		const elapsed = startedAt ? ` · ${((Date.now() - startedAt) / 1000).toFixed(0)}s` : "";
		status.textContent = (text === "Running..." && lastVerb ? lastVerb : text) + elapsed;
		updateActivityRing();
		tokchip.hidden = total === 0;
		if (total > 0) {
			const turnIn = usage.requestTokens || usage.inputTokens;
			tokchip.textContent = `in ${fmt(turnIn)} · out ${fmt(usage.turnOutputTokens || usage.outputTokens)}` +
				(usage.cacheReadTokens > 0 ? ` · cached ${fmt(usage.cacheReadTokens)}` : "");
			tokchip.title = `Last request — input ${turnIn.toLocaleString()}, output ${(usage.turnOutputTokens || usage.outputTokens).toLocaleString()}\nRun totals — input ${usage.inputTokens.toLocaleString()}, output ${usage.outputTokens.toLocaleString()}, cache read ${usage.cacheReadTokens.toLocaleString()}, cache write ${usage.cacheWriteTokens.toLocaleString()}`;
		}
	};

	const startTimer = () => {
		clearInterval(elapsedTimer);
		elapsedTimer = setInterval(() => {
			if (statusText.startsWith("Running")) {
				setStatus("Running...");
				updateGroupTitle("Working for");
				// Tick live elapsed labels on running action cards.
				const secs = startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
				for (const n of timeline.querySelectorAll(".live-elapsed")) n.textContent = `${fmtDur(secs)}`;
			}
		}, 1000);
	};
	const stopTimer = () => {
		clearInterval(elapsedTimer);
		elapsedTimer = 0;
		startedAt = 0;
	};

	const describeInput = (/** @type {any} */ name = undefined, /** @type {any} */ input = undefined) => {
		if (typeof input === "string") {
			try { input = JSON.parse(input); } catch { return input.length > 90 ? input.slice(0, 87) + "…" : input; }
		}
		if (!input || typeof input !== "object") return "";
		const p = input.path ?? input.pattern ?? input.command ?? input.cmd ?? "";
		if (name === "run_command") return String(p).replace(/\s+/g, " ").slice(0, 90);
		if (name === "list_files") return p === "." ? "repo root" : String(p);
		if (name === "read_file" && input.start_line) return `${p} (${input.start_line}-${input.end_line ?? "end"})`;
		if (name === "edit_file" && Array.isArray(input.edits)) return `${p} (${input.edits.length} edit(s))`;
		if (name === "read_files" && Array.isArray(input.files)) {
			const names = input.files.map((/** @type {any} */ f = undefined) => String(f?.path ?? "")).filter(Boolean);
			const list = names.join(", ");
			return list.length > 90 ? `${names[0]} +${names.length - 1} more` : list;
		}
		return String(p);
	};

	/** Result rollup for the collapsed tool row, e.g. "1,204 lines", "3 matches". */
	const resultDetail = (/** @type {any} */ name = undefined, /** @type {any} */ output = undefined) => {
		const lines = String(output || "").split("\n").filter((l) => l.trim());
		const plural = (/** @type {any} */ n = undefined, /** @type {any} */ one = undefined, /** @type {any} */ many = undefined) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
		if (!lines.length) return "";
		if (name === "read_file") {
			const n = lines.filter((l) => /^\s*\d+\|/.test(l)).length;
			return n ? plural(n, "line", "lines") : "";
		}
		if (name === "list_files") return plural(lines.length, "entry", "entries");
		if (name === "search_files") return plural(lines.filter((l) => /:\d+:/.test(l)).length, "match", "matches");
		return "";
	};

	const fmtMs = (/** @type {any} */ ms = undefined) => {
		ms = Number(ms) || 0;
		if (ms < 1000) return "";
		const s = ms / 1000;
		return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
	};

	const copyIconButton = (/** @type {any} */ text = undefined, /** @type {any} */ title = undefined) => {
		const copy = el("button", "perm-copy");
		copy.type = "button";
		copy.title = title;
		copy.setAttribute("aria-label", title);
		copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
		copy.addEventListener("click", async (/** @type {any} */ e = undefined) => {
			e.stopPropagation();
			try {
				await navigator.clipboard.writeText(text);
				copy.classList.add("copied");
				copy.title = "Copied";
				setTimeout(() => {
					copy.classList.remove("copied");
					copy.title = title;
				}, 1400);
			} catch {
				copy.title = "Copy failed";
			}
		});
		return copy;
	};

	/** A section label with a copy button for the exact text beneath it (raw, not the formatted view). */
	const copyLabel = (/** @type {string} */ label, /** @type {string} */ text, /** @type {string} */ title) => {
	const head = el("div", "tool-result-head");
	head.appendChild(el("span", "tool-io-label", label));
	head.appendChild(copyIconButton(text, title));
	return head;
	};
	
	const commandResult = (/** @type {any} */ raw = undefined, /** @type {any} */ ok = undefined) => {
		const clean = prettyOut(String(raw || "")).replace(/\x1b\[[0-9;]*m/g, "").trim();
		const match = /^exit\s+(-?\d+)\s*(?:\n|$)/i.exec(clean);
		return {
			code: match ? Number(match[1]) : ok ? 0 : 1,
			text: match ? clean.slice(match[0].length).trim() : clean,
		};
	};

	/**
	 * One permission model for every tool: while an ask is open the work card is
	 * held hidden — allow removes the ask and unhides it, deny drops the card.
	 * Keys: run_command → `c:<cmd>`, file/write tools → `p:<normPath>`.
	 */
	const permPending = new Set();
	/** The card an ask covers — by callId when the ask carries it, else the
	 * path/command permKey fallback (older persisted events, callId-less asks). */
	const heldCard = (/** @type {any} */ key = undefined) => tools.get(key) ?? [...tools.values()].find((/** @type {any} */ c = undefined) => c.dataset?.permKey === key);
	/** A decision lands: allow unhides the work card and removes the ask row;
	 * deny keeps the rejected ask and drops the held card. */
	const settlePerm = (/** @type {any} */ row = undefined, /** @type {any} */ allowed = undefined) => {
		const key = String(row?.dataset?.permKey || "");
		permPending.delete(key);
		const held = heldCard(key);
		if (allowed) {
			if (held) {
				held.hidden = false;
				delete held.dataset.permHeld;
			}
			row.remove();
			return;
		}
		if (held) {
			if (held.dataset.toolId) tools.delete(held.dataset.toolId);
			const i = pendingEdits.findIndex((/** @type {any} */ pe = undefined) => pe.card === held);
			if (i >= 0) pendingEdits.splice(i, 1);
			held.remove();
		}
		refreshPhase();
	};
	/** Work cards mount a beat late — the ask lands right after tool.requested and
	 * claims the card before it paints, so there is no show-then-hide repaint.
	 * Any approvable tool can be claimed by callId or by its permKey. */
	/** Work cards queue for batch-end mount (see pendingMounts/attachWorkCard at
	 * file end) — an ask in the same batch claims the card before it paints. */

	/** Unwrap {"error": "…"} JSON envelopes so failures read as text. */
	const prettyOut = (/** @type {any} */ raw = undefined) => {
		const t = String(raw || "").trim();
		if (t.startsWith("{")) {
			try {
				const j = JSON.parse(t);
				const msg = j.error ?? j.message;
				if (typeof msg === "string") return msg;
			} catch { /* not JSON */ }
		}
		return raw;
	};

	/** Numbered unified-diff rows: new-file numbers for +/ctx, old for −. */
	/** @type {Record<string, any[]>} */ const LANG_BY_EXT = {
		ts: ["typescript", "TS"], tsx: ["typescript", "TSX"], js: ["javascript", "JS"], jsx: ["javascript", "JSX"],
		mjs: ["javascript", "JS"], cjs: ["javascript", "JS"], json: ["json", "JSON"], py: ["python", "PY"],
		css: ["css", "CSS"], html: ["xml", "HTML"], htm: ["xml", "HTML"], xml: ["xml", "XML"], svg: ["xml", "SVG"],
		sh: ["bash", "SH"], bash: ["bash", "SH"], zsh: ["bash", "SH"], md: ["markdown", "MD"], go: ["go", "GO"], rs: ["rust", "RS"],
	};
	/** Highlight.js language id + short badge + split name/dir for a file path. */
	const fileLang = (/** @type {any} */ path = undefined) => {
		const full = String(path || "");
		const name = full.split("/").pop() || "";
		const ext = name.includes(".") ? (name.split(".").pop() || "").toLowerCase() : "";
		const [lang, badge] = LANG_BY_EXT[ext] || [null, ext.slice(0, 4).toUpperCase() || "TXT"];
		return { lang, badge, name, dir: full.slice(0, full.length - name.length).replace(/\/$/, "") };
	};
	const normPath = (/** @type {any} */ p = undefined) => String(p ?? "").replace(/^\.\//, "").replace(/^\/+/, "");
	const parseInput = (/** @type {any} */ input = undefined) => {
		if (typeof input === "string") {
			try { return JSON.parse(input) ?? {}; } catch { return {}; }
		}
		return input && typeof input === "object" ? input : {};
	};

	/** One diff code line, highlighted when the language is bundled (media/highlight.js). */
	const codeCell = (/** @type {any} */ text = undefined, /** @type {any} */ lang = undefined) => {
		const span = el("span", "fd-code");
		const hl = /** @type {any} */ (globalThis).hljs;
		if (lang && text && hl?.getLanguage?.(lang)) span.innerHTML = hl.highlight(text, { language: lang, ignoreIllegals: true }).value;
		else span.textContent = text || " ";
		return span;
	};
	const renderDiffRows = (/** @type {any} */ rows = undefined, /** @type {any} */ lang = undefined, /** @type {any} */ truncated = undefined) => {
		const pre = el("div", "diff-body");
		for (const r of rows) {
			if (r.cls === "fd-fold") {
				pre.appendChild(el("div", "fd-fold", "⋯"));
				continue;
			}
			const line = el("div", `fd-row ${r.cls}`);
			line.appendChild(el("span", "fd-num", r.num ? String(r.num) : ""));
			line.appendChild(codeCell(r.text, lang));
			pre.appendChild(line);
		}
		if (truncated) pre.appendChild(el("div", "fd-trunc", "…truncated…"));
		return pre;
	};
	// Parses formatUnifiedWithContext / formatHunks text. Numbers appear only when the text has @@ headers.
	const parseDiffRows = (/** @type {any} */ diff = undefined, cap = 400) => {
		const rows = [];
		let oldN = 0, newN = 0, truncated = false, numbered = false;
		const num = (/** @type {any} */ n = undefined) => (numbered ? n : 0);
		for (const l of String(diff || "").split("\n")) {
			const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
			if (h) {
				numbered = true;
				oldN = Number(h[1]);
				newN = Number(h[2]);
				if (rows.length) rows.push({ cls: "fd-fold" });
				continue;
			}
			if (/^… \(\d+ more lines\)$/.test(l)) { truncated = true; break; }
			if (l === "…") { rows.push({ cls: "fd-fold" }); continue; }
			if (rows.length >= cap) { truncated = true; break; }
			if (l.startsWith("+")) rows.push({ num: num(newN++), cls: "fd-l-add", text: l.slice(1) });
			else if (l.startsWith("-")) rows.push({ num: num(oldN++), cls: "fd-l-del", text: l.slice(1) });
			else if (l.startsWith(" ")) rows.push({ num: num(newN++), cls: "fd-l-ctx", text: l.slice(1) });
		}
		return { rows, truncated };
	};
	/** Finished write: numbered lines with context, highlighted for the file's language. */
	const renderEditorDiff = (/** @type {any} */ diff = undefined, /** @type {any} */ path = undefined) => {
		const { rows, truncated } = parseDiffRows(diff);
		return renderDiffRows(rows, fileLang(path).lang, truncated);
	};

	const READ_TOOLS = new Set(["read_file", "read_files"]);
	/** Read results as an editor view: one highlighted, numbered block per file
	 *  (### path sections from read_files; bare "path (lines a-b of n)" for read_file). */
	const renderReadOutput = (/** @type {any} */ text = undefined, cap = 400) => {
		const wrap = el("div", "readout");
		const rawChunks = [];
		// Split into sections; text before the first ### belongs to the first (unnamed) section.
		const parts = String(text).split(/^### /m);
		for (const [pi, part] of parts.entries()) {
			if (!part.trim()) continue;
			let section = pi === 0 ? part : part; // header text is part of the section lines
			let headPath = "";
			if (pi > 0) {
				const nl = section.indexOf("\n");
				headPath = (nl === -1 ? section : section.slice(0, nl)).replace(/\s+\(failed\)\s*$/, "").trim();
				section = nl === -1 ? "" : section.slice(nl + 1);
			}
			const lines = section.split("\n");
			let path = headPath, meta = "";
			// Meta line: "path (lines a-b of n)." — may repeat the section path or stand alone.
			const metaMatch = lines[0] && /^(.*?) \(lines \d+[-–](?:\d+|end) of \d+\)/.exec(lines[0]);
			if (metaMatch) {
				path = path || metaMatch[1].trim();
				meta = /\(lines .*$/.exec(lines[0])?.[0] || "";
				lines.shift();
			}
			const rows = [];
			const rest = [];
			let truncated = false;
			for (const l of lines) {
				const m = /^\s*(\d+)\| ?(.*)$/.exec(l);
				if (m) {
					if (rows.length >= cap) truncated = true;
					else rows.push({ num: Number(m[1]), cls: "fd-l-ctx", text: m[2] });
				} else if (l.trim()) rest.push(l);
			}
			if (!rows.length) {
				rawChunks.push((pi > 0 ? `### ${part}` : part).trim());
				continue;
			}
			if (path || meta) {
				const head = el("div", "ro-head");
				head.appendChild(el("span", "ro-path", path));
				if (meta) head.appendChild(el("span", "ro-meta", meta));
				wrap.appendChild(head);
			}
			wrap.appendChild(renderDiffRows(rows, fileLang(path).lang, truncated));
			if (rest.length) wrap.appendChild(el("pre", "io", rest.join("\n")));
		}
		for (const chunk of rawChunks) wrap.appendChild(el("pre", "io", chunk));
		return wrap;
	};

	const EDIT_TOOLS = new Set(["edit_file", "write_file", "append_file", "insert_lines"]);
	/** Proposed lines for an edit call — available as soon as the call starts, before the write runs. */
	const previewRows = (/** @type {any} */ name = undefined, /** @type {any} */ input = undefined, cap = 200) => {
		/** @type {any} */ const rows = [];
		let truncated = false;
		const lines = (/** @type {any} */ s = undefined) => (s ? String(s).replace(/\n$/, "").split("\n") : []);
		const push = (/** @type {any} */ cls = undefined, /** @type {any} */ text = undefined) => {
			if (rows.length >= cap) truncated = true;
			else rows.push({ num: 0, cls, text });
		};
		if (name === "edit_file" && Array.isArray(input?.edits)) {
			input.edits.forEach((/** @type {any} */ e = undefined, /** @type {any} */ i = undefined) => {
				if (i > 0) rows.push({ cls: "fd-fold" });
				for (const l of lines(e?.old_text)) push("fd-l-del", l);
				for (const l of lines(e?.new_text)) push("fd-l-add", l);
			});
		} else {
			for (const l of lines(input?.content)) push("fd-l-add", l);
		}
		return { rows, truncated };
	};

	/** Head of an editor card: language badge, file name, dir, +/- totals, and status. */
	const editorHead = (/** @type {any} */ path = undefined, { added = 0, removed = 0, status = "", cls = "" } = {}) => {
		const { badge, name, dir } = fileLang(path);
		const head = el("summary", "diff-editor-head");
		head.appendChild(el("span", "diff-lang", badge));
		const fileName = el("span", "diff-file-name", name || path || "file");
		fileName.title = path;
		head.appendChild(fileName);
		if (dir) head.appendChild(el("span", "diff-dir", dir));
		const stats = el("span", "file-stats");
		if (added) stats.appendChild(el("span", "stat-add", `+${added}`));
		if (removed) stats.appendChild(el("span", "stat-del", `−${removed}`));
		head.appendChild(stats);
		head.appendChild(el("span", `diff-status ${cls}`.trim(), status));
		return head;
	};
	const setEditStatus = (/** @type {any} */ card = undefined, /** @type {any} */ text = undefined, cls = "") => {
		const s = card.querySelector(".diff-status");
		if (!s) return;
		s.textContent = text;
		s.className = `diff-status ${cls}`.trim();
	};
	/** Icon actions shared by edit cards and standalone file rows. */
	const fileActions = (/** @type {any} */ path = undefined, /** @type {any} */ target = undefined) => {
		const actions = el("span", "file-actions");
		for (const [label, type, title] of [["↗", "review", "Open diff"], ["✓", "acceptChange", "Accept changes"], ["✗", "rejectChange", "Revert file"]]) {
			const btn = el("button", "file-btn", label);
			btn.title = title;
			btn.addEventListener("click", (/** @type {any} */ e = undefined) => {
				e.stopPropagation();
				vscode.postMessage({ type, path });
				if (type !== "review") target.remove();
			});
			actions.appendChild(btn);
		}
		return actions;
	};
	/** @type {any} */ const pendingEdits = [];
	const pendingEditCard = (/** @type {any} */ name = undefined, /** @type {any} */ input = undefined, /** @type {any} */ path = undefined) => {
		const card = el("details", "diff-editor pending");
		card.dataset.state = "pending";
		card.open = true;
		card.appendChild(editorHead(path, { status: "Editing…", cls: "pending" }));
		const { rows, truncated } = previewRows(name, input);
		card.appendChild(renderDiffRows(rows, fileLang(path).lang, truncated));
		return card;
	};
	const takePending = (/** @type {any} */ path = undefined) => {
		const key = normPath(path);
		/** @type {any} */ const i = pendingEdits.findIndex((/** @type {any} */ e) => e.path === key);
		return i < 0 ? null : pendingEdits.splice(i, 1)[0].card;
	};
	const dropPending = (/** @type {any} */ card = undefined) => {
		/** @type {any} */ const i = pendingEdits.findIndex((/** @type {any} */ e) => e.card === card);
		if (i >= 0) pendingEdits.splice(i, 1);
	};
	/** Fills an edit card in place: header with totals/actions, then the real diff when present. */
	const fillEditorCard = (/** @type {any} */ card = undefined, /** @type {any} */ { path, diff = "", added = 0, removed = 0, status = "", cls = "" } = {}) => {
		card.classList.remove("pending");
		card.dataset.state = "done";
		card.open = startedAt > 0;
		if (card.open) openEditorCard = card;
		const head = editorHead(path, { added, removed, status, cls });
		head.appendChild(fileActions(path, card));
		card.replaceChildren(head);
		if (diff) card.appendChild(renderEditorDiff(diff, path));
	};
	/** Marks edit cards whose result never arrived (stop, failure, or restore mid-edit). */
	// A paused run's Continue/Stop only works while its agent is alive; any
	// terminal event (or a replayed one) retires those buttons.
	const retirePaused = () => {
		for (const n of timeline.querySelectorAll(".paused-actions")) n.remove();
	};
	const settlePending = (/** @type {any} */ label = undefined) => {
		for (const { card } of pendingEdits) {
			if (card.dataset.state !== "pending") continue;
			card.classList.remove("pending");
			card.dataset.state = "interrupted";
			setEditStatus(card, label, "muted");
		}
		pendingEdits.length = 0;
		// Non-edit tool cards still in flight (their tool-finished never came —
		// the run was stopped or died) flip to interrupted instead of spinning
		// "Running" forever.
		for (const card of new Set(tools.values())) {
			if (!card.isConnected || !card.classList?.contains("running")) continue;
			card.classList.remove("running");
			card.classList.add("error");
			const stat = card.querySelector(".tool-status");
			if (stat) {
				stat.textContent = "";
				stat.appendChild(el("span", "act-pill err", label));
			}
			card.open = false;
			if (openToolCard === card) openToolCard = null;
		}
		// Unanswered asks can't resolve anymore — the loop is gone. Keep the row
		// as the record of what was requested, drop the dead buttons, and reveal
		// the held work card as interrupted (it never ran, but stays visible).
		for (const row of timeline.querySelectorAll(".step.permission")) {
			if (row.querySelector(".perm-decision")) continue;
			row.querySelector(".perm-btns")?.remove();
			(row.querySelector(".perm-card") || row).appendChild(el("span", "perm-decision", `✗ ${String(label).toLowerCase()}`));
			// The held card never ran, but reveal it as interrupted — while
			// building we want to see exactly what the agent was asking for.
			const held = heldCard(String(row.dataset.permKey || ""));
			if (held?.dataset.permHeld) {
				held.hidden = false;
				delete held.dataset.permHeld;
				if (held.classList.contains("running")) {
					held.classList.remove("running");
					held.classList.add("error");
					const stat = held.querySelector(".tool-status");
					if (stat) {
						stat.textContent = "";
						stat.appendChild(el("span", "act-pill err", label));
					}
					if (openToolCard === held) openToolCard = null;
				}
			}
		}
		permPending.clear();
		refreshPhase();
	};

	/** What a failed call means. Only a TOOL ERROR is a failure of the run: a tool that threw or could not do
	 *  its job. A build or test that fails is the work in progress (the model reads it and corrects itself),
	 *  and an edit that does not match is iteration too. Refusals are harness policy, counted on their own. */
	const BUILD_TEST_RE = /\b(mvn|gradle|gradlew|pytest|go\s+test|cargo|make|javac|tsc|jest|vitest|junit|npm\s+(run\s+)?(test|build|lint)|pnpm\s+(run\s+)?(test|build)|yarn\s+(test|build))\b/;
	const EDIT_TOOLS_RE = /^(write_file|edit_file|append_file|insert_lines|replace_lines|undo_edit|file_editor|create_file|delete_file)$/;
	const callKind = (/** @type {string} */ name = "", /** @type {any} */ input = undefined) => {
		if (EDIT_TOOLS_RE.test(name)) return "edit";
		if (name === "run_command" || name === "bash" || name === "shell") {
			const cmd = String(input?.command ?? "");
			return BUILD_TEST_RE.test(cmd) ? "buildtest" : "tool";
		}
		return "tool";
	};
	/** Per-run counters for the summary card — reset on run-started. */
	/** `edits`: every file change of the run in order, with the turn it happened in — the card's per-turn list. */
	let runStats = { toolsFailed: 0, checksPassed: 0, checksFailed: 0, refused: 0, buildRuns: 0, buildRed: 0, files: new Map(), edits: /** @type {any[]} */ ([]) };
	const resetRunStats = () => { runStats = { toolsFailed: 0, checksPassed: 0, checksFailed: 0, refused: 0, buildRuns: 0, buildRed: 0, files: new Map(), edits: [] }; runOutcomes.length = 0; };
	/** Ordered (key, ok) outcome log for resolution-aware failure accounting —
	 *  iteration failures resolve when the same target later succeeds. */
	const runOutcomes = /** @type {{key: string, ok: boolean, label: string}[]} */ ([]);
	/** Groups outcomes by target — a failure counts as unresolved only when its
	 *  target's LAST outcome is still a failure. Compile-fix cycles net to zero. */
	const resolutionSummary = () => {
		const byKey = new Map();
		for (const o of runOutcomes) {
			if (!byKey.has(o.key)) byKey.set(o.key, { label: o.label, fails: 0, ok: false });
			const g = byKey.get(o.key);
			if (!o.ok) g.fails++;
			g.ok = o.ok; // last outcome wins — ordered log
		}
		let resolvedFails = 0, unresolvedFails = 0;
		const unresolvedKeys = [];
		for (const g of byKey.values()) {
			if (g.ok) resolvedFails += g.fails;
			else if (g.fails) { unresolvedFails += g.fails; unresolvedKeys.push(g.fails > 1 ? `${g.label} ×${g.fails}` : g.label); }
		}
		return { resolvedFails, unresolvedFails, unresolvedKeys };
	};
	/** Net change per file: the host's (text before the run vs now) where it has the file, else the sum of the run's
	 *  changes to it. Returns {path, added, removed}. */
	const runFiles = (/** @type {any} */ hostFiles = undefined, /** @type {any[]} */ edits = []) => {
		const out = new Map();
		if (Array.isArray(hostFiles)) for (const f of hostFiles) out.set(f.path, { path: f.path, added: f.added || 0, removed: f.removed || 0 });
		const summed = new Map();
		for (const e of edits) {
			if (out.has(e.path)) continue;
			const t = summed.get(e.path) ?? { path: e.path, added: 0, removed: 0 };
			t.added += e.added;
			t.removed += e.removed;
			summed.set(e.path, t);
		}
		return [...out.values(), ...summed.values()];
	};
	/** The run's file changes turn by turn: what each turn changed, and who (a file tool, a shell command, the harness). */
	const renderEditsByTurn = (/** @type {any[]} */ edits = []) => {
		const box = el("details", "result-turns");
		const turns = new Set(edits.map((e) => e.turn));
		box.appendChild(el("summary", "muted", `Changes by turn — ${edits.length} change${edits.length === 1 ? "" : "s"} over ${turns.size} turn${turns.size === 1 ? "" : "s"}`));
		const list = el("ul", "outcome-list");
		for (const e of edits) {
			const li = el("li", "outcome-item");
			li.appendChild(el("span", "turn-no muted", e.turn ? `T${e.turn}` : "·"));
			li.appendChild(el("span", "outcome-text", `${e.kind === "created" ? "✚" : e.kind === "deleted" ? "✖" : "✎"} ${e.path}`));
			const st = el("span", "file-stats");
			if (e.counted) {
				if (e.added) st.appendChild(el("span", "stat-add", `+${e.added}`));
				if (e.removed) st.appendChild(el("span", "stat-del", `−${e.removed}`));
				if (!e.added && !e.removed) st.appendChild(el("span", "muted", "no change"));
			} else st.appendChild(el("span", "muted", "lines not counted"));
			li.appendChild(st);
			if (e.by) li.appendChild(el("span", "plan-by", e.by === "harness" ? "harness" : "shell"));
			list.appendChild(li);
		}
		box.appendChild(list);
		return box;
	};
	/** What the run accomplished, from the harness: each requirement of the request with its verdict, then the plan's tasks. */
	const outcomeMark = (/** @type {string} */ s = "") => (s === "met" || s === "done" ? "✓" : s === "unmet" || s === "blocked" || s === "failed" ? "✗" : s === "unconfirmed" ? "?" : s === "in_progress" ? "▸" : "○");
	/** The run's requirements, met or not, with the reason for each one not met. */
	const renderRequirements = (/** @type {any[]} */ reqs = []) => {
		const box = el("div", "result-outcome result-requirements");
		const met = reqs.filter((/** @type {any} */ r = undefined) => r.status === "met").length;
		const unsure = reqs.filter((/** @type {any} */ r = undefined) => r.status === "unconfirmed").length;
		box.appendChild(el("div", "outcome-head", `Requirements — ${met} of ${reqs.length} met${unsure ? `, ${unsure} not confirmed` : ""}`));
		const list = el("ul", "outcome-list");
		for (const r of reqs) {
			const li = el("li", `outcome-item ${r.status}`);
			li.appendChild(el("span", "outcome-mark", outcomeMark(r.status)));
			li.appendChild(el("span", "outcome-text", r.text));
			// Met by the run's own tests only, or with a name left out: the user is the one to look.
			if ((r.status !== "met" || r.ownWord) && r.reason) li.appendChild(el("div", "outcome-reason muted", r.reason.length > 220 ? `${r.reason.slice(0, 220)}…` : r.reason));
			list.appendChild(li);
		}
		box.appendChild(list);
		return box;
	};
	const renderOutcome = (/** @type {any} */ outcome = undefined, /** @type {{requirements?: boolean}} */ opts = {}) => {
		const box = el("div", "result-outcome");
		const mark = outcomeMark;
		const reqs = Array.isArray(outcome.requirements) ? outcome.requirements : [];
		if (reqs.length && opts.requirements !== false) box.appendChild(renderRequirements(reqs));
		const tasks = Array.isArray(outcome.tasks) ? outcome.tasks : [];
		if (tasks.length) {
			const done = tasks.filter((/** @type {any} */ t = undefined) => t.status === "done").length;
			box.appendChild(el("div", "outcome-head", `Plan — ${done} of ${tasks.length} task${tasks.length === 1 ? "" : "s"} done`));
			const list = el("ul", "outcome-list");
			for (const t of tasks) {
				const li = el("li", `outcome-item ${t.status}`);
				li.appendChild(el("span", "outcome-mark", mark(t.status)));
				li.appendChild(el("span", "outcome-text", t.title));
				if (t.by !== "plan") li.appendChild(el("span", "plan-by", t.by === "harness" ? "added by harness" : "split by harness"));
				list.appendChild(li);
			}
			box.appendChild(list);
		}
		return box;
	};
	/** Resolution key: file operations group by path, commands by normalized invocation. */
	const outcomeKey = (/** @type {any} */ name = undefined, /** @type {any} */ input = undefined) => {
		const inp = input ?? {};
		if (name === "run_command" && inp.command) {
			let cmd = String(inp.command).trim().replace(/^cd\s+\S+\s*&&\s*/, "").split("|")[0].trim();
			// Strip leading env assignments quote-aware (CLASSPATH="a b" java …) — naive
			// whitespace splitting otherwise leaks the quoted interior as fake positionals.
			for (;;) {
				const m = cmd.match(/^\w+=("([^"]*)"|\S+)\s+/);
				if (!m) break;
				cmd = cmd.slice(m[0].length);
			}
			// Key on binary + last positional: "mvn clean compile" and "mvn compile" are the
			// same operation for resolution — the fix succeeds when either passes.
			const tokens = cmd.split(/\s+/).filter((t) => t && !t.startsWith("-") && !t.includes("=") && !/^\d?>>?/.test(t));
			const binary = tokens[0] ?? "";
			const goal = tokens.length > 1 ? tokens[tokens.length - 1] : "";
			const sig = goal && goal !== binary ? `${binary} ${goal}` : binary;
			return { key: `cmd:${sig}`, label: sig || "command" };
		}
		if (inp.path) return { key: `file:${inp.path}`, label: String(inp.path).split("/").pop() };
		return { key: `tool:${name}`, label: name };
	};

	/** @type {Record<string, string[]>} */ const TOOL_STYLE = {
		read_file: ["📄", "Read", "Reading"],
		read_files: ["📄", "Read", "Reading"],
		list_files: ["🔍", "Listed", "Listing"],
		search_files: ["🔍", "Searched", "Searching"],
		write_file: ["✎", "Wrote", "Writing"],
		edit_file: ["✎", "Edited", "Editing"],
		append_file: ["✎", "Appended", "Appending"],
		insert_lines: ["✎", "Edited", "Editing"],
		run_command: ["›_", "Ran", "Running"],
		memory_write: ["✦", "Saved", "Saving"],
	};
	const toolVerb = (/** @type {any} */ name = undefined) => TOOL_STYLE[name] || ["⛭", name, name];

	const showEmpty = () => {
		setEmptyMode(true);
		timeline.innerHTML = "";
		timeline.scrollTop = 0;
		const empty = el("div", "empty");
		const hero = el("div", "empty-hero");
		const logo = el("div", "empty-logo");
		logo.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4v16"/><path d="M19 4l-9 8 9 8"/><circle cx="10" cy="12" r="1.5" fill="currentColor"/></svg>';
		hero.appendChild(logo);
		hero.appendChild(el("div", "empty-kicker", "Kronyx · Agentic engineering in your editor"));
		hero.appendChild(el("h1", "empty-headline", "From prompts to production."));
		hero.appendChild(el("p", "empty-copy", "Understand your code, make changes, and verify them before you ship."));
		hero.appendChild(el("div", "empty-sub", "Try a starting point"));
		const list = el("div", "empty-prompts");
		for (const p of ["Explain this codebase", "Fix a bug in the open file"]) {
			const b = el("button", "prompt-chip", p);
			b.addEventListener("click", () => {
				task.value = p;
				autogrow();
				task.focus();
				persist();
			});
			list.appendChild(b);
		}
		hero.appendChild(list);
		empty.appendChild(hero);
		timeline.appendChild(empty);
	};

	// ---------- composer ----------

	const autogrow = () => {
		if (window.CSS?.supports("field-sizing", "content")) return;
		task.style.height = "auto";
		task.style.height = `${task.scrollHeight}px`;
	};
	window.addEventListener("resize", () => {
		autogrow();
		if (!menu.hidden) closeMenu();
	});
	// ---------- @ mention typeahead ----------
	// Typing @<fragment> queries the host for workspace files; the dropdown
	// completes the path as text (not an attachment). The @ token runs from the
	// @ character to the caret — no whitespace inside.
	const composerEl = /** @type {HTMLElement} */ (document.getElementById("composer"));
	/** @type {any} */ let mention = null;
	let mentionSeq = 0;
	let mentionTimer = 0;

	const closeMention = () => {
		mention = null;
		composerEl.querySelector(".mention-menu")?.remove();
	};

	const mentionToken = () => {
		const pos = task.selectionStart;
		if (pos !== task.selectionEnd) return null;
		const m = /(?:^|\s)@([\w./+-]*)$/.exec(task.value.slice(0, pos));
		if (!m) return null;
		return { start: pos - m[1].length - 1, query: m[1] };
	};

	const renderMention = () => {
		if (!mention) return;
		let menu = /** @type {HTMLElement|null} */ (composerEl.querySelector(".mention-menu"));
		if (!menu) {
			menu = el("div", "mention-menu");
			composerEl.appendChild(menu);
		}
		menu.replaceChildren();
		if (!mention.matches.length) {
			menu.appendChild(el("div", "mention-empty", "No matching files"));
			return;
		}
		mention.sel = Math.min(mention.sel, mention.matches.length - 1);
		mention.matches.forEach((/** @type {string} */ rel, /** @type {number} */ i) => {
			const slash = rel.lastIndexOf("/");
			const item = el("div", `mention-item${i === mention.sel ? " selected" : ""}`);
			if (slash >= 0) {
				item.appendChild(el("span", "mention-dir", `${rel.slice(0, slash + 1)}`));
				item.appendChild(el("span", "mention-base", rel.slice(slash + 1)));
			} else {
				item.appendChild(el("span", "mention-base", rel));
			}
			item.addEventListener("mousedown", (e) => {
				e.preventDefault();
				pickMention(i);
			});
			menu.appendChild(item);
		});
	};

	const pickMention = (/** @type {number} */ i) => {
		if (!mention) return;
		const rel = mention.matches[i];
		if (typeof rel !== "string") return;
		const pos = task.selectionStart;
		task.value = `${task.value.slice(0, mention.start)}@${rel} ${task.value.slice(pos)}`;
		const caret = mention.start + rel.length + 2;
		task.selectionStart = task.selectionEnd = caret;
		closeMention();
		task.focus();
		autogrow();
		persist();
	};

	const updateMention = () => {
		const tok = mentionToken();
		if (!tok) return closeMention();
		if (mention && mention.start === tok.start && mention.query === tok.query) return;
		clearTimeout(mentionTimer);
		mentionTimer = setTimeout(() => {
			const cur = mentionToken();
			if (!cur) return closeMention();
			const id = `mq-${++mentionSeq}`;
			mention = { start: cur.start, query: cur.query, id, matches: [], sel: 0 };
			vscode.postMessage({ type: "fileQuery", id, query: cur.query });
		}, 120);
	};

	task.addEventListener("input", () => {
		autogrow();
		persist();
		updateMention();
	});
	task.addEventListener("click", () => {
		if (!mentionToken()) closeMention();
	});
	task.addEventListener("blur", () => setTimeout(closeMention, 150));

	const submit = () => {
		const text = task.value.trim();
		if (!text || sendBtn.hidden) return;
		vscode.postMessage(cloudEnv ? { type: "runCloud", task: text, mode } : { type: "run", task: text, mode, pick: { modelId, profile: modelProfile }, engine, autonomy });
		task.value = "";
		attachments.clear();
		attachmentPreviews.replaceChildren();
		attachmentPreviews.hidden = true;
		autogrow();
		persist();
	};

	task.addEventListener("keydown", (e) => {
		if (mention) {
			if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
				e.preventDefault();
				mention.sel = (mention.sel + 1) % Math.max(mention.matches.length, 1);
				renderMention();
				return;
			}
			if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
				e.preventDefault();
				mention.sel = (mention.sel - 1 + mention.matches.length) % Math.max(mention.matches.length, 1);
				renderMention();
				return;
			}
			if (e.key === "Enter" && mention.matches.length) {
				e.preventDefault();
				pickMention(mention.sel);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				closeMention();
				return;
			}
		}
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			submit();
		}
	});
	sendBtn.addEventListener("click", submit);
	stopBtn.addEventListener("click", () => vscode.postMessage({ type: "stop" }));



	// ---------- popup menu ----------

	const closeMenu = () => {
		menu.hidden = true;
		menu.innerHTML = "";
	};

	document.addEventListener("mousedown", (e) => {
		if (!menu.hidden && !menu.contains(/** @type {Node} */ (e.target)) && !(e.target instanceof HTMLElement && e.target.closest(".chip, .icon-btn"))) {
			closeMenu();
		}
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") closeMenu();
	});

	/**
	 * @param {HTMLElement} anchor
	 * @param {{search?: boolean, wide?: boolean, below?: boolean, items: any[]}} config
	 * items: {header} | {icon, label, desc, checked, disabled, onPick}
	 */
	const openMenu = (/** @type {any} */ anchor = undefined, /** @type {any} */ config = undefined) => {
		if (!menu.hidden && menu.dataset.anchor === anchor.id) {
			closeMenu();
			return;
		}
		menu.innerHTML = "";
		menu.dataset.anchor = anchor.id;
		menu.classList.toggle("wide", !!config.wide);
		const rows = new Map();
		if (config.search) {
			const input = el("input", "menu-search");
			input.placeholder = "Search models, providers or capabilities";
			const empty = el("div", "menu-hint", "No matching models");
			empty.hidden = true;
			input.addEventListener("input", () => {
				const q = input.value.trim().toLowerCase().split(/\s+/);
				let matches = 0;
				for (const [row, item] of rows) {
					const visible = q.every((term) => item.matches?.(term) ?? !term);
					row.classList.toggle("filtered-out", !visible);
					if (visible) matches++;
				}
				list.scrollTop = 0;
				empty.hidden = matches > 0;
				for (const header of menu.querySelectorAll(".menu-header")) {
					let node = header.nextElementSibling;
					let visible = false;
					while (node && !node.classList.contains("menu-header")) {
						if (!node.classList.contains("filtered-out")) visible = true;
						node = node.nextElementSibling;
					}
					header.classList.toggle("filtered-out", !visible && input.value.length > 0);
				}
			});
			const filters = el("div", "menu-chips");
			for (const label of ["Coding", "Vision", "Tools", "Reasoning", "Audio", "Free"]) {
				const key = label.toLowerCase();
				const button = el("button", "menu-chip", label);
				if (key === "coding") button.title = "Coding mentioned in the model name, tags or description";
				const terms = () => input.value.toLowerCase().split(/\s+/).filter(Boolean);
				const sync = () => {
					const on = terms().includes(key);
					button.classList.toggle("on", on);
					button.setAttribute("aria-pressed", String(on));
				};
				button.addEventListener("click", () => {
					const words = terms();
					input.value = (words.includes(key) ? words.filter((w) => w !== key) : [...words, key]).join(" ");
					input.dispatchEvent(new Event("input"));
				});
				input.addEventListener("input", sync);
				sync();
				filters.appendChild(button);
			}
			menu.append(input, filters, el("div", "menu-hint", "USD per 1M tokens · Try in<=1 out<5"), empty);
			setTimeout(() => input.focus(), 0);
		}
		if (config.chips) {
			const row = el("div", "menu-chips");
			for (const c of config.chips) {
				const b = el("button", c.active ? "menu-chip on" : "menu-chip", c.label);
				b.addEventListener("click", (/** @type {any} */ e = undefined) => {
					e.stopPropagation();
					c.onPick();
				});
				row.appendChild(b);
			}
			menu.appendChild(row);
		}
		const list = el("div", "menu-list");
		for (const item of config.items) {
			if (item.header) {
				list.appendChild(el("div", "menu-header", item.header));
				continue;
			}
			const row = el("div", `menu-item${item.disabled ? " disabled" : ""}`);
			rows.set(row, item);
			row.classList.toggle("selected", !!item.checked);
			if (item.icon) row.appendChild(el("span", "menu-icon", item.icon));
			const col = el("div", "menu-text");
			col.appendChild(el("div", "menu-label", item.label));
			if (item.price) col.appendChild(el("div", "menu-price", item.price));
			if (item.desc) col.appendChild(el("div", "menu-desc", item.desc));
			row.appendChild(col);
			if (item.onInfo) {
				const info = el("button", "menu-info", "ⓘ");
				info.title = "Model details";
				info.addEventListener("click", (/** @type {any} */ e = undefined) => {
					e.stopPropagation();
					item.onInfo();
				});
				row.appendChild(info);
			}
			if (item.checked) row.appendChild(el("span", "menu-check", "✓"));
			if (!item.disabled) {
				row.addEventListener("click", () => {
					closeMenu();
					item.onPick?.();
				});
			}
			list.appendChild(row);
		}
		menu.appendChild(list);
		menu.hidden = false;
		const rect = anchor.getBoundingClientRect();
		menu.style.maxHeight = config.wide ? `min(480px, 75vh, ${Math.max(100, rect.top - 12)}px)` : "";
		menu.style.left = `${Math.max(4, rect.left)}px`;
		if (config.wide && rect.top < 220) {
			menu.style.maxHeight = "calc(100vh - 16px)";
			menu.style.top = "8px";
			menu.style.bottom = "auto";
		} else if (config.below) {
			menu.style.top = `${rect.bottom + 6}px`;
			menu.style.bottom = "auto";
		} else {
			menu.style.bottom = `${document.body.clientHeight - rect.top + 6}px`;
			menu.style.top = "auto";
		}
		if (menu.offsetWidth + rect.left > document.body.clientWidth) {
			menu.style.left = `${Math.max(4, document.body.clientWidth - menu.offsetWidth - 4)}px`;
		}

	};

	// ---------- chips ----------

	const modeLabelFor = (/** @type {any} */ id = undefined) => MODES.find((m) => m.id === id)?.label ?? id;

	/** @type {Record<string, string>} */
	/** @type {Record<string, string>} */ const ENGINE_LABELS = { auto: "Auto", cline: "Cline SDK", responses: "Responses API", conversations: "Conversations API", chat: "Chat Completions" };
	/** @type {Record<string, string>} */
	const ENGINE_DESCS = {
		auto: "Best shape the provider serves: Conversations on direct OpenAI, then Responses, then Chat",
		cline: "Cline SDK transport: any provider, including Anthropic",
		responses: "OpenAI-compatible Responses API, stateless wire",
		conversations: "OpenAI Conversations API (direct api.openai.com): server-side history, delta sends, server compaction",
		chat: "OpenAI-compatible chat completions API",
	};

	/** @type {Record<string, string>} */ const MODE_ICONS = { code: "</>", smart: "✦", ask: "◯", plan: "≡", bypass: "⛨" };
	const svg = (/** @type {any} */ paths = undefined) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
	/** @type {Record<string, string>} */ const MODE_SVGS = {
		code: svg('<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>'),
		smart: svg('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z"/>'),
		ask: svg('<circle cx="12" cy="12" r="9"/><path d="M9.2 9a3 3 0 0 1 5.8 1c0 2-3 2.6-3 4.5"/><line x1="12" y1="17.5" x2="12" y2="17.6"/>'),
		plan: svg('<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'),
		bypass: svg('<path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10z"/><path d="M4 4l16 16"/>'),
	};

	/** @type {Record<string, string>} */ const MODE_PLACEHOLDERS = {
		ask: "Ask a question about the codebase…",
		plan: "Describe what to plan…",
	};

	const refreshChips = () => {
		modeLabel.textContent = modeLabelFor(mode);
		/** @type {HTMLElement} */ (document.getElementById("mode-icon")).innerHTML = MODE_SVGS[mode] || MODE_SVGS.code;
		const { id, profile } = displayedModel();
		const name = runningNow ? id : catalogModel()?.label || id;
		modelLabel.textContent = name || "Model";
		const provider = document.getElementById("model-provider");
		const rate = document.getElementById("model-rate");
		const pricing = catalogModel()?.pricing;
		if (provider) provider.textContent = profile || "";
		if (rate) rate.textContent = id ? priceLabel(pricing, true) : "";
		modelBtn.title = [runningNow ? "Running" : "Model", profile, id, id && priceLabel(pricing)].filter(Boolean).join(" · ");
		engineBtn.title = `API shape: ${ENGINE_LABELS[engine] || engine} · ${AUTONOMY_LABELS[autonomy] || autonomy}`;
		task.placeholder = MODE_PLACEHOLDERS[mode] || "Ask, plan, or describe a change…";
	};

	modeBtn.addEventListener("click", () => {
		openMenu(modeBtn, {
			items: MODES.map((m) => ({
				icon: MODE_ICONS[m.id],
				label: m.label,
				desc: m.desc,
				checked: m.id === mode,
				onPick: () => {
					mode = m.id;
					refreshChips();
					persist();
					vscode.postMessage({ type: "setMode", mode });
				},
			})),
		});
	});

	engineBtn.addEventListener("click", () => {
		// Only shapes the provider matrix supports; auto is always offered. When the
		// host has not pushed support yet, show everything rather than an empty menu.
		const pool = supportedShapes.length ? ENGINES.filter((id) => id === "auto" || supportedShapes.includes(id)) : ENGINES;
		openMenu(engineBtn, {
			items: [
				{ header: "API shape" },
				...pool.map((id) => ({
					label: ENGINE_LABELS[id],
					desc: ENGINE_DESCS[id],
					checked: id === engine,
					onPick: () => {
						engine = id;
						refreshChips();
						persist();
						vscode.postMessage({ type: "setEngine", engine });
					},
				})),
				{ header: "Autonomy" },
				...AUTONOMIES.map((id) => ({
					label: AUTONOMY_LABELS[id],
					desc: AUTONOMY_DESCS[id],
					checked: id === autonomy,
					onPick: () => {
						autonomy = id;
						refreshChips();
						persist();
						vscode.postMessage({ type: "setAutonomy", autonomy });
					},
				})),
			],
		});
	});

	const reopenModelMenu = () => {
		const query = menu.querySelector("input")?.value;
		menu.dataset.anchor = "";
		showModelMenu();
		const input = menu.querySelector("input");
		if (input && query) {
			input.value = query;
			input.dispatchEvent(new Event("input"));
		}
	};
	const showModelMenu = () => {
		const pool = groups.length > 0 ? groups : [{ profile: modelProfile, active: true, models }];
		const scoped = pool.filter((g) => !providerFilter || g.profile === providerFilter);
		const all = scoped.flatMap((g) => g.models.map((m) => ({ m, profile: g.profile })));
		/** @type {any[]} */ const recent = recentModels
			// Entries are {id, profile}; legacy persisted entries are bare ids — resolve those against the current profile.
			.map((r) => all.find((e) => e.m.id === (typeof r === "string" ? r : r.id) && e.profile === (typeof r === "string" ? modelProfile : r.profile)))
			.filter((e) => e && (e.m.id !== modelId || e.profile !== modelProfile));
		const items = [];
		if (modelId && (!providerFilter || providerFilter === modelProfile)) {
			const selected = catalogModel();
			items.push({ header: "Selected model" }, modelItem(selected || { id: modelId }, modelProfile));
		}
		if (recent.length > 0) {
			items.push({ header: "Recently used" });
			for (const e of recent) items.push(modelItem(e.m, e.profile));
		}
		for (const g of scoped) {
			const remaining = g.models.filter((m) => (m.id !== modelId || g.profile !== modelProfile)
				&& !recent.some((e) => e.profile === g.profile && e.m.id === m.id));
			if (!remaining.length && g.models.length) continue;
			items.push({ header: groups.length > 0 ? `${g.profile}${g.active ? " · active" : ""}` : recent.length > 0 ? "All models" : "Models" });
			if (g.models.length === 0) items.push({ label: "No models loaded", disabled: true });
			for (const m of remaining) items.push(modelItem(m, g.profile));
		}
		const chips =
			pool.length > 1
				? [
						{ label: "All", active: !providerFilter, onPick: () => { providerFilter = ""; reopenModelMenu(); } },
						...pool.map((g) => ({
							label: g.active ? `${g.profile} · active` : g.profile,
							active: providerFilter === g.profile,
							onPick: () => { providerFilter = g.profile; reopenModelMenu(); },
						})),
					]
				: undefined;
		openMenu(modelBtn, { search: true, wide: true, chips, items });
	};
	modelBtn.addEventListener("click", () => { providerFilter = ""; showModelMenu(); });

	const fmtToks = (/** @type {any} */ n = undefined) => (n == null ? "" : n >= 1e6 ? `${n / 1e6}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
	const fmtPrice = (/** @type {any} */ v = undefined) => {
		if (v == null) return "";
		return "$" + Number((v * 1e6).toPrecision(6));
	};
	/** @param {{input?:number, output?:number} | undefined} pricing */
	const priceLabel = (pricing, compact = false) => {
		const { input, output } = pricing || {};
		if (input === 0 && output === 0) return compact ? "Free" : "Free · $0 input / $0 output";
		if (input == null && output == null) return compact ? "—" : "Price unavailable";
		const i = fmtPrice(input) || "—", o = fmtPrice(output) || "—";
		return compact ? `${i}/${o} /1M` : `${i} input · ${o} output / 1M tokens`;
	};
	const modelDesc = (/** @type {any} */ m = undefined) => {
		const parts = [];
		if (m.label && m.label !== m.id) parts.push(m.id);
		if (m.contextWindow) parts.push(`${fmtToks(m.contextWindow)} ctx`);
		if (m.maxTokens) parts.push(`${fmtToks(m.maxTokens)} out`);
		const modalities = [m.modalities?.input?.join("+"), m.modalities?.output?.join("+")].filter(Boolean).join("→");
		if (modalities && modalities !== "text→text") parts.push(modalities);
		if (m.supportedParameters?.includes("tools")) parts.push("tools");
		if (m.reasoning?.length || m.supportedParameters?.includes("reasoning")) parts.push("reasoning");
		if (m.tags?.length) parts.push(m.tags.slice(0, 3).join(", "));
		return parts.join(" · ");
	};

	/** Record a pick and tell the host which provider profile it belongs to (pins the run's provider). */
	const chooseModel = (/** @type {any} */ m = undefined, /** @type {any} */ profile = undefined) => {
		modelId = m.id;
		modelProfile = profile || "";
		recentModels = [{ id: m.id, profile: modelProfile }, ...recentModels.filter((r) => (typeof r === "string" ? r : r.id) !== m.id || (typeof r === "string" ? modelProfile : r.profile) !== modelProfile)].slice(0, 3);
		refreshChips();
		updateActivityRing();
		persist();
		vscode.postMessage({ type: "setModel", modelId, profile: modelProfile || undefined });
	};

	/** @param {any} m @param {string} profile */
	const modelMatcher = (m, profile) => {
		const parameters = m.supportedParameters || [];
		const coding = /\b(?:coding|coder|programming|code generation|software (?:engineering|development)|code completion|codex)\b/i.test([m.id, m.label, m.description, ...(m.tags || [])].join(" "));
		const keywords = [profile, m.id, m.label, modelDesc(m), m.owner, coding && "coding",
			m.tags?.includes("tool-use") && "tools", ...parameters, ...(m.tags || []),
			...(m.reasoning || []), m.reasoning?.length && "reasoning",
			m.modalities?.input?.includes("image") && "vision",
			parameters.includes("tools") && "function calling",
			m.pricing?.input === 0 && m.pricing?.output === 0 && "free",
		].filter(Boolean).join(" ").toLowerCase();
		return (/** @type {string} */ term) => {
			const price = /^(in|input|out|output)(<=|>=|=|<|>)\$?(\d*\.?\d+)$/.exec(term);
			if (!price) return keywords.includes(term);
			const rate = m.pricing?.[price[1].startsWith("in") ? "input" : "output"];
			if (rate == null || rate < 0) return false;
			const value = Number((rate * 1e6).toPrecision(12));
			const limit = Number(price[3]);
			switch (price[2]) {
				case "<": return value < limit;
				case ">": return value > limit;
				case "<=": return value <= limit;
				case ">=": return value >= limit;
				default: return value === limit;
			}
		};
	};
	const modelItem = (/** @type {any} */ m = undefined, /** @type {any} */ profile = undefined) => ({
		label: profile ? `${profile} / ${m.label || m.id}` : m.label || m.id,
		matches: modelMatcher(m, profile),
		price: priceLabel(m.pricing),
		desc: modelDesc(m) || m.description?.slice(0, 120),
		checked: m.id === modelId && (modelProfile ? profile === modelProfile : !profile),
		onInfo: () => showModelDetail(m, profile),
		onPick: () => chooseModel(m, profile),
	});

	const showModelDetail = (/** @type {any} */ m = undefined, /** @type {any} */ profile = undefined) => {
		const overlay = el("div", "detail-overlay");
		const card = el("div", "detail-card");
		const head = el("div", "detail-head");
		const back = el("button", "detail-back", "← Back");
		back.title = "Back to model list";
		back.addEventListener("click", () => overlay.remove());
		head.appendChild(back);
		const title = el("div", "detail-title");
		title.appendChild(el("div", "detail-name", m.label || m.id));
		if (m.label && m.label !== m.id) title.appendChild(el("div", "detail-id", m.id));
		head.appendChild(title);
		const actions = el("div", "detail-actions");
		const use = el("button", "detail-use", "Use model");
		use.addEventListener("click", () => {
			chooseModel(m, profile);
			overlay.remove();
			closeMenu();
		});
		actions.appendChild(use);
		const close = el("button", "detail-close", "✕");
		close.title = "Close";
		close.addEventListener("click", () => {
			overlay.remove();
			closeMenu();
		});
		actions.appendChild(close);
		head.appendChild(actions);
		card.appendChild(head);
		const fmtDate = (/** @type {any} */ ts = undefined) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "");
		const perTok = (/** @type {any} */ v = undefined) => (v == null ? "" : `$${v} / tok`);
		const rows = [
			["ID", m.id],
			["Owner", m.owner],
			["Context", m.contextWindow ? `${m.contextWindow.toLocaleString()} tok` : ""],
			["Max output", m.maxTokens ? `${m.maxTokens.toLocaleString()} tok` : ""],
			["Modalities", [m.modalities?.input?.join("+"), m.modalities?.output?.join("+")].filter(Boolean).join("→")],
			["Input price", m.pricing?.input != null ? `${fmtPrice(m.pricing.input)} / Mtok (${perTok(m.pricing.input)})` : ""],
			["Output price", m.pricing?.output != null ? `${fmtPrice(m.pricing.output)} / Mtok (${perTok(m.pricing.output)})` : ""],
			["Tags", (m.tags || []).join(", ")],
			["Parameters", (m.supportedParameters || []).join(", ")],
			["Reasoning", (m.reasoning || []).join(", ")],
			["Knowledge", m.knowledgeCutoff],
			["Released", fmtDate(m.releasedAt)],
		];
		const grid = el("div", "detail-grid");
		for (const [k, v] of rows) {
			if (!v) continue;
			const item = el("div", "detail-item");
			item.appendChild(el("span", "detail-key", k));
			item.appendChild(el("span", "detail-val", String(v)));
			grid.appendChild(item);
		}
		card.appendChild(grid);
		if (m.description) card.appendChild(el("p", "detail-desc", m.description));
		overlay.appendChild(card);
		overlay.addEventListener("mousedown", (/** @type {any} */ e = undefined) => {
			e.stopPropagation();
			if (e.target === overlay) overlay.remove();
		});
		document.body.appendChild(overlay);
	};

	attachBtn.addEventListener("click", () => {
		const pick = (/** @type {any} */ kind = undefined) => () => vscode.postMessage({ type: "attach", kind });
		openMenu(attachBtn, {
			items: [
				{ icon: "⇪", label: "Upload file", onPick: pick("upload") },
				{ header: "Context" },
				{ icon: "</>", label: "Files", onPick: pick("file") },
				{ icon: "⬒", label: "Directories", onPick: pick("directory") },
				{ icon: "✦", label: "Skills", desc: "Coming soon", disabled: true },
				{ icon: "❞", label: "Conversations", desc: "Coming soon", disabled: true },
				{ icon: "⑂", label: "Git", desc: "Coming soon", disabled: true },
				{ icon: "⌘", label: "MCP servers", desc: "Coming soon", disabled: true },
				{ icon: "§", label: "Rules", desc: "Coming soon", disabled: true },
				{ icon: "≣", label: "Plans", desc: "Coming soon", disabled: true },
				{ icon: "›_", label: "Terminal", desc: "Coming soon", disabled: true },
				{ icon: "◎", label: "Codemaps", desc: "Coming soon", disabled: true },
				{ icon: "/", label: "Slash commands", desc: "Coming soon", disabled: true },
				{ header: "Run target" },
				{ icon: "⌂", label: "Local", desc: "Run in this workspace", checked: !cloudEnv, onPick: () => { cloudEnv = false; persist(); } },
				{ icon: "☁", label: "Cloud", desc: "Run in an E2B sandbox", checked: cloudEnv, onPick: () => { cloudEnv = true; persist(); } },
				{ header: "Context actions" },
				{ icon: "≋", label: "Compact context", desc: "Next model turn", onPick: () => vscode.postMessage({ type: "compact" }) },
				{ icon: "⌫", label: "Clear context", desc: "Next task starts fresh", onPick: () => vscode.postMessage({ type: "clearContext" }) },
			],
		});
	});

	mentionBtn.addEventListener("click", () => vscode.postMessage({ type: "attach", kind: "file" }));

	refreshChips();
	autogrow();
	showEmpty();
	vscode.postMessage({ type: "requestState" });

	// ---------- events ----------

	// Run-scoped step counter: iteration fields on this run's events give the
	// true span, so old stored run-finished payloads (which recorded the
	// session-cumulative turn) don't misreport.
	let iterMin = 0;
	let iterMax = 0;

	/** Applies one queued event to the DOM. Batching/coalescing is the queue's
	 * job — this is a pure per-event reducer. */
	const handleEvent = (/** @type {any} */ msg = undefined) => {
		// First post-run-started event ends the "Analyzing" gap — the model answered.
		if (awaitingFirst && msg.type !== "run-started") {
			awaitingFirst = false;
			refreshPhase();
		}
		// Any activity proves the run is alive — the stall flag clears with it.
		if (stalledIdle && msg.type !== "run-stalled") {
			stalledIdle = 0;
			refreshPhase();
		}
		if (typeof msg.iteration === "number" && msg.iteration > 0) {
			iterMax = Math.max(iterMax, msg.iteration);
			iterMin = iterMin ? Math.min(iterMin, msg.iteration) : msg.iteration;
		}
		switch (msg.type) {
			case "state":
				if (ENGINES.includes(msg.engine)) engine = msg.engine;
				if (AUTONOMIES.includes(msg.autonomy)) autonomy = msg.autonomy;
				if (Array.isArray(msg.supportedShapes)) supportedShapes = msg.supportedShapes;
				mode = msg.mode || mode;
				if (typeof msg.modelId === "string") modelId = msg.modelId;
				models = msg.models || models;
				groups = msg.groups || groups;
				if (typeof msg.modelProfile === "string") modelProfile = msg.modelProfile;
				if (typeof msg.signedIn === "boolean") signedIn = msg.signedIn;
				if (Array.isArray(msg.sessions)) {
					sessionTabs = msg.sessions;
					moreTabs = Array.isArray(msg.moreSessions) ? msg.moreSessions : [];
					const nextSession = msg.activeSession || activeSession;
					if (nextSession !== activeSession) {
						drafts[activeSession] = task.value;
						task.value = drafts[nextSession] || "";
						activeSession = nextSession;
						autogrow();
					}
					renderTabs();
				}
				refreshAuthBanner();
				refreshChips();
				updateActivityRing();
				persist();
				break;
			case "fileMatches": {
				// Typeahead answer — applies only to the query still open.
				if (mention && mention.id === msg.id) {
					mention.matches = Array.isArray(msg.matches) ? msg.matches : [];
					renderMention();
				}
				break;
			}
			case "insertMention": {
				const sep = task.value.length > 0 && !task.value.endsWith(" ") && !task.value.endsWith("\n") ? " " : "";
				task.value += `${sep}@${msg.text} `;
				task.focus();
				autogrow();
				break;
			}
			case "insertAttachment": {
				const a = msg.attachment;
				if (!a?.path || attachments.has(a.path)) break;
				const sep = task.value.length > 0 && !task.value.endsWith(" ") && !task.value.endsWith("\n") ? " " : "";
				task.value += `${sep}@${a.path} `;
				const card = el("div", `attachment-preview ${a.dataUrl ? "image" : "file"}`);
				if (a.dataUrl) {
					const image = document.createElement("img");
					image.src = a.dataUrl;
					image.alt = a.name;
					card.appendChild(image);
				} else {
					card.appendChild(el("span", "attachment-file-icon", a.kind === "directory" ? "▱" : "⌑"));
					card.appendChild(el("span", "attachment-name", a.name));
				}
				const remove = el("button", "attachment-remove", "×");
				remove.type = "button";
				remove.title = `Remove ${a.name}`;
				remove.addEventListener("click", () => {
					card.remove();
					attachments.delete(a.path);
					task.value = task.value.replace(`@${a.path} `, "").replace(`@${a.path}`, "");
					attachmentPreviews.hidden = attachments.size === 0;
					autogrow();
					persist();
				});
				card.appendChild(remove);
				attachments.set(a.path, card);
				attachmentPreviews.appendChild(card);
				attachmentPreviews.hidden = false;
				task.focus();
				autogrow();
				persist();
				break;
			}
			case "cloud-status":
				cloudStatus.hidden = false;
				cloudStatus.textContent = `☁ ${msg.text}`;
				break;
			case "reset":
				showEmpty();
				// Timeline was just wiped — every cached element is detached now.
				// Clear them or new events append into dead DOM.
				runGroup = null;
				runEl = null;
					boardEl = null;
				boardSig = "";
				progressEl = null;
				streamMsg = null;
				streamText = "";
				streamReasoning = null;
				reasoningText = "";
				thoughts = null;
				groupStats = { added: 0, removed: 0, files: new Set() };
				boardTasks.clear();
				callInfo.clear();
				callGuess.clear();
				runCalls.clear();
				permPending.clear();
				runningNow = false;
				awaitingFirst = false;
				refreshPhase();
				liveAnchor = null;
				tools.clear();
				pendingEdits.length = 0;
				attachments.clear();
				attachmentPreviews.replaceChildren();
				attachmentPreviews.hidden = true;
				usage = {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					reasoningTokens: 0,
					totalCost: 0,
					iteration: 0,
					contextMsgs: 0,
					contextBudget: 0,
				};
				setRunning(false);
				stopTimer();
				setStatus("Idle");
				lastCompactEl = null;
				break;
			case "run-started": {
				runModel = msg.modelId ? { id: msg.modelId, profile: msg.modelProfile || "", contextWindow: msg.contextWindow } : undefined;
				lastAssistantText = "";
				timeline.querySelectorAll(".qa-survey").forEach((n) => n.remove());
				retirePaused();
				// A new run invalidates any ask left open by the previous one —
				// the tool call that owned it is gone.
				permPending.clear();
				// A previous group left open (missing terminal event, mid-run
				// reload) would swallow this run's bubble and cards inside its
				// collapsed body — close it before the new bubble lands.
				closeGroup("Worked for");
				// Each run owns a section; its bubble, work group and result all
				// mount inside it and can't bleed into neighbouring runs.
				runEl = el("div", "run-section");
				timeline.appendChild(runEl);
				iterMin = iterMax = 0;
				startedAt = Date.now();
				startTimer();
				const card = el("div", "step task");
				const bubble = el("div", "body bubble");
				bubble.appendChild(el("div", "bubble-label", "You"));
				if (runModel) bubble.appendChild(el("div", "run-model", [runModel.profile, runModel.id].filter(Boolean).join(" · ")));
				bubble.appendChild(el("div", "bubble-text", msg.task));
				card.appendChild(bubble);
				card.appendChild(
					el("span", "msg-time", evTime(msg)),
				);
				add(card);
				resetRunStats();
				// Each run owns one plan board (debug mode) and one progress
				// card; refs persist so narration can resolve ids between boards.
				boardEl = null;
				stripEl = null;
				stripNow = "";
				boardSig = "";
				boardActive = false;
				callGuess.clear();
				runCalls.clear();
				liveAnchor = null;
				progressEl = null;
				// Streaming/thought elements from a run that ended mid-delta point
				// inside its collapsed card — clear them or the new run's text is
				// written into dead, invisible DOM ("content on top of content").
				streamMsg = null;
				streamText = "";
				streamReasoning = null;
				reasoningText = "";
				lastReasoningNorm = "";
				thoughts = null;
				lastCompactEl = null;
				awaitingFirst = true;
				setRunning(true);
				setStatus("Running...");
				break;
			}
			case "reasoning": {
				ensureSegment();
				const text = String(msg.text || "");
				const norm = text.replace(/\s+/g, " ").trim();
				if (streamReasoning) {
					// Final event for the segment we already streamed — update it
					// in place instead of opening a duplicate Thoughts pill.
					// The segment mounted at first-delta position; replay mounts
					// it here — re-attach so live and replay agree.
					if (thoughts?.isConnected) add(thoughts);
					streamReasoning.classList.remove("streaming");
					if (norm) {
						reasoningText = text;
						streamReasoning.textContent = text;
						lastReasoningNorm = norm;
					} else {
						lastReasoningNorm = reasoningText.replace(/\s+/g, " ").trim();
					}
					setThoughtPreview(reasoningText);
					streamReasoning = null;
					reasoningText = "";
				} else if (norm && norm !== lastReasoningNorm) {
					lastReasoningNorm = norm;
					newThoughtSegment(text).appendChild(el("div", "reasoning-text", text));
				}
				scrollMaybe();
				break;
			}
			case "reasoning-delta": {
				ensureSegment();
				if (!streamReasoning) {
					reasoningText = "";
					streamReasoning = el("div", "reasoning-text streaming", "");
					newThoughtSegment().appendChild(streamReasoning);
				}
				reasoningText += msg.text;
				streamReasoning.textContent = reasoningText;
				streamReasoning.scrollTop = streamReasoning.scrollHeight;
				setThoughtPreview(reasoningText);
				scrollMaybe();
				break;
			}
			case "assistant-text": {
				if (msg.text) lastAssistantText = String(msg.text);
				// The streaming bubble already rendered these deltas — finalize it
				// in place instead of appending the same text as a second card.
				if (streamMsg?.isConnected) {
					// Re-attach at this event's sequence position: the bubble was
					// mounted where the first delta arrived, but replay mounts the
					// final text here — keep live and replay identical.
					add(streamMsg);
					streamMsg.classList.remove("streaming");
					streamMsg.querySelector(".k-body")?.replaceChildren(...narrationNodes(String(msg.text || streamText)));
					if (!streamMsg.querySelector(".msg-time")) streamMsg.appendChild(el("span", "msg-time", evTime(msg)));
					streamMsg = null;
					streamText = "";
					break;
				}
				streamMsg = null;
				streamText = "";
				// Narration is always a segment boundary: close the work group so
				// it collapses to its one-liner and the text lands top-level. Never
				// tie this to whether work has mounted yet — mount timing made it
				// flaky, and differed between live and replay.
				closeGroup("Worked for");
				const card = el("div", "step assistant");
				const body = el("div", "k-body");
				for (const n of narrationNodes(msg.text)) body.appendChild(n);
				card.appendChild(body);
				card.appendChild(
					el(
						"span",
						"msg-time",
						evTime(msg),
					),
				);
				add(card);
				break;
			}
			case "assistant-clear": {
				// The turn's deltas were recovered syntax or call-only noise with no
				// final text — the streaming bubble must go, not freeze mid-fragment.
				streamMsg?.remove();
				streamMsg = null;
				streamText = "";
				break;
			}
			case "assistant-delta": {
				if (!streamMsg) {
					// Same boundary as assistant-text: close the work group first,
					// stream the bubble top-level.
					closeGroup("Worked for");
					streamMsg = el("div", "step assistant");
					streamMsg.appendChild(el("div", "k-body"));
					add(streamMsg, true);
				}
				streamText += msg.text;
				// The queue already folded consecutive deltas — render once per batch.
				streamMsg.querySelector(".k-body")?.replaceChildren(...narrationNodes(streamText + "▍"));
				scrollMaybe();
				break;
			}
			case "tool-started": {
				ensureSegment();
				callInfo.set(msg.id, { name: msg.name, ok: undefined, input: msg.input });
				runCalls.add(msg.id);
				if (liveAnchor) callGuess.set(msg.id, liveAnchor);
				if (HARNESS_TOOLS.has(msg.name)) break;
				const permKey =
					msg.name === "run_command" && msg.input?.command
						? `c:${String(msg.input.command).trim()}`
						: EDIT_TOOLS.has(msg.name)
							? `p:${normPath(parseInput(msg.input).path)}`
							: "";
				if (permPending.has(msg.id) || (permKey && permPending.has(permKey))) break;
				const [icon, verb] = toolVerb(msg.name);
				lastVerb = `${verb} ${describeInput(msg.name, msg.input)}…`;
				setStatus("Running...");
				refreshPhase();
				if (EDIT_TOOLS.has(msg.name)) {
					const input = parseInput(msg.input);
					const path = normPath(input.path);
					const card = pendingEditCard(msg.name, input, path);
					card.dataset.toolId = msg.id;
					card.dataset.permKey = permKey;
					tools.set(msg.id, card);
					pendingEdits.push({ path, card });
					attachWorkCard(card, msg.id, permKey);
					break;
				}
				const card = el("details", "step tool running");
				card.dataset.tool = msg.name;
				const summary = el("summary");
				summary.appendChild(el("span", "twisty", "›"));
				summary.appendChild(el("span", "tool-icon", icon));
				summary.appendChild(el("span", "tool-name", verb));
				summary.appendChild(el("span", "tool-arg", describeInput(msg.name, msg.input)));
				summary.appendChild(el("span", "tool-detail muted"));
				const stat = el("span", "tool-status");
				stat.appendChild(el("span", "live-elapsed muted", "0s"));
				stat.appendChild(el("span", "act-pill run", "Running"));
				summary.appendChild(stat);
				card.appendChild(summary);
				card.dataset.toolId = msg.id;
				if (msg.name === "run_command" && msg.input?.command) card.dataset.cmd = msg.input.command;
				card.dataset.permKey = permKey;
				tools.set(msg.id, card);
				// Open while running; collapse the previous card so only one stays expanded.
				if (openToolCard && openToolCard !== card) openToolCard.open = false;
				card.open = true;
				openToolCard = card;
				attachWorkCard(card, msg.id, permKey);
				break;
			}
			case "tool-finished": {
				if (msg.refused) runStats.refused++;
				else {
					const info = callInfo.get(msg.id);
					const kind = callKind(info?.name ?? msg.name, info?.input);
					if (kind === "buildtest") {
						runStats.buildRuns++;
						if (!msg.ok) runStats.buildRed++;
					} else if (kind === "tool") {
						const k = outcomeKey(info?.name ?? msg.name, info?.input);
						runOutcomes.push({ key: k.key, ok: !!msg.ok, label: k.label });
					}
				}
				const info = callInfo.get(msg.id);
				if (info) info.ok = msg.ok;
				markCards();
				if (HARNESS_TOOLS.has(msg.name)) {
					const i = info?.input && typeof info.input === "object" ? info.input : {};
					const ref = [i.taskId ?? i.id, i.stepId].filter(Boolean).join("/");
					const arg = `${ref}${i.status ? ` → ${i.status}` : ""}`;
					const tail = msg.ok ? "" : ` ✗ ${clip(String(msg.output || "").replace(/\s+/g, " ").trim(), 80)}`;
					const line = el("div", "step info harness");
					line.append(...refNodes(`kronyx plan — ${msg.name}${arg ? ` ${arg}` : ""}${tail}`));
					add(line);
					break;
				}
				/** @type {any} */ const card = tools.get(msg.id);
				if (!card) break;
				attachIo(card, info?.input, msg.output, msg.ok);
				if (card.classList.contains("diff-editor")) {
					dropPending(card);
					if (!msg.ok) {
						runStats.toolsFailed++;
						card.dataset.state = "failed";
						card.classList.remove("pending");
						setEditStatus(card, "Not applied", "err");
						card.open = true;
						const out = prettyOut(String(msg.output || "")).replace(/\x1b\[[0-9;]*m/g, "").trim();
						if (out) card.appendChild(el("pre", "io io-err", out));
					} else if (card.dataset.state === "pending") {
						card.classList.remove("pending");
						card.dataset.state = "done";
						setEditStatus(card, "No changes", "muted");
					}
					lastVerb = "";
					refreshPhase();
					break;
				}
				card.classList.remove("running");
				card.classList.add(msg.ok ? "ok" : "error");
				// Consolidate to a single line: icon verb arg · detail … duration ✓/✗
				const summary = card.querySelector("summary");
				const det = card.querySelector(".tool-detail");
				if (det) {
					const d = resultDetail(msg.name, msg.output);
					det.textContent = d ? `· ${d}` : "";
				}
				const stat = card.querySelector(".tool-status");
				if (stat) {
					stat.textContent = "";
					const dur = fmtMs(msg.durationMs);
					if (dur) stat.appendChild(el("span", "muted", dur));
					stat.appendChild(
						msg.ok
							? el("span", "tool-check", "✓")
							: el("span", "act-pill err", "Failed"),
					);
				}
				if (!msg.ok) runStats.toolsFailed++;
				card.classList.add("done-line");
				if (openToolCard === card) openToolCard = null;
				// Completed command cards keep their result visible; other successful
				// tools collapse to a concise line.
				if (summary && msg.ok) {
					card.innerHTML = "";
					card.appendChild(summary);
				}
				if (card.dataset.cmd) {
					const result = commandResult(msg.output, msg.ok);
					const resultBox = el("div", "tool-result");
					const commandHead = el("div", "tool-result-head");
					commandHead.appendChild(el("span", "tool-result-label", "Command"));
					commandHead.appendChild(copyIconButton(card.dataset.cmd, "Copy command"));
					resultBox.appendChild(commandHead);
					resultBox.appendChild(el("pre", "io cmd-full", card.dataset.cmd));
					const outputHead = el("div", "tool-result-head");
					outputHead.appendChild(el("span", "tool-result-label", "Output"));
					if (result.text) outputHead.appendChild(copyIconButton(result.text, "Copy output"));
					resultBox.appendChild(outputHead);
					if (result.text) resultBox.appendChild(el("pre", `io${msg.ok ? "" : " io-err"}`, result.text));
					resultBox.appendChild(el("div", `tool-exit${msg.ok ? "" : " failed"}`, `${msg.ok ? "Exited" : "Failed"} with code ${result.code}`));
					card.appendChild(resultBox);
					card.open = false;
				} else {
					const cleanOutput = prettyOut(String(msg.output || "")).replace(/\x1b\[[0-9;]*m/g, "").trim();
					// Copy gives the tool's output exactly as the model received it, not the formatted view.
					if (cleanOutput) card.appendChild(copyLabel("Output", String(msg.output || ""), "Copy tool response"));
					if (cleanOutput) {
						if (msg.ok && READ_TOOLS.has(msg.name)) card.appendChild(renderReadOutput(cleanOutput));
						else card.appendChild(el("pre", `io${msg.ok ? "" : " io-err"}`, cleanOutput));
					}
					card.open = false;
				}
				lastVerb = "";
				refreshPhase();
				break;
			}
			case "task-named": {
				// Ledger names feed ref resolution ({t1}/**t1** → title chips)
				// whether or not the debug board is emitted. Merge — statuses and
				// callIds stay owned by task-board/step updates.
				const t = boardTasks.get(msg.id) ?? { id: msg.id, title: "", steps: [] };
				if (msg.title) t.title = msg.title;
				for (const s of msg.steps || []) {
					const ex = (t.steps || []).find((/** @type {any} */ x = undefined) => x.id === s.id);
					if (ex) ex.text = s.text;
					else (t.steps = t.steps || []).push({ id: s.id, text: s.text, status: "pending", callIds: [] });
				}
				boardTasks.set(msg.id, t);
				break;
			}
			case "task-board": {
				boardActive = true;
				const tasks = msg.tasks || [];
				// task-board events only arrive when kronyx.harness.debug is on —
				// the card and its badges are harness development surfaces.
				const sig = tasks.map((/** @type {any} */ t = undefined) => t.id).join(",");
				if (sig !== boardSig || !boardEl || !boardEl.isConnected) {
					boardEl = el("div", "step taskboard");
					add(boardEl);
					boardSig = sig;
				} else {
					// Move the live card to the current position so progress isn't
					// buried in a collapsed earlier segment.
					/** @type {any} */ const target = runGroup?.querySelector(".group-body") ?? runEl ?? timeline;
					if (boardEl.parentNode !== target) add(boardEl);
				}
				boardTasks.clear();
				for (const t of tasks) boardTasks.set(t.id, t);
				rebuildAttribution();
				const head = el("div", "board-head");
				head.appendChild(el("span", "board-label", "Plan"));
				const counts = tasks.reduce((/** @type {any} */ acc = undefined, /** @type {any} */ t = undefined) => ((acc[t.status] = (acc[t.status] || 0) + 1), acc), {});
				head.appendChild(
					el(
						"span",
						"board-rollup",
						Object.entries(counts)
							.map(([s, n]) => `${n} ${s.replace("_", " ")}`)
							.join(" · "),
					),
				);
				const rows = tasks.map((/** @type {any} */ t = undefined) => {
					const row = el("details", `board-task ${t.status}`);
					// Superseded plans stay as collapsed history — one active plan at a time.
					row.open = t.status !== "stale";
					const title = el("summary", "board-title");
					title.appendChild(el("span", "twisty", "›"));
					title.appendChild(el("span", "board-name", t.title));
					if (t.planId) title.appendChild(el("span", "board-adopt", t.planId));
					if (t.from) title.appendChild(el("span", "board-adopt", `↩ run ${String(t.from).slice(0, 8)}`));
					title.appendChild(el("span", `board-pill ${t.status}`, t.status.replace("_", " ")));
					row.appendChild(title);
					const list = el("ul", "board-steps");
					for (const s of t.steps || []) {
						const li = el("li", `board-step ${s.status}`, `${s.text} · ${s.status}`);
						// The step's tool-call subtree: locked callIds, plus calls
						// tentatively serving it while it's in progress.
						const calls = el("ul", "call-list");
						for (const cid of s.callIds || []) calls.appendChild(callRow(cid));
						for (const [cid, ref] of callGuess) if (ref === `${t.id}/${s.id}` && !(s.callIds || []).includes(cid)) calls.appendChild(callRow(cid, true));
						if (calls.childNodes.length) li.appendChild(calls);
						list.appendChild(li);
					}
					row.appendChild(list);
					return row;
				});
				// Off-plan calls: finished, cited by no step, still in the feed.
				const orphans = [...runCalls].filter((cid) => {
					const i = callInfo.get(cid);
					return i && i.ok !== undefined && !/^task_/.test(i.name) && i.name !== "log_slice" && !attributed.has(cid) && !callGuess.has(cid);
				});
				if (orphans.length) {
					const det = el("details", "board-task offplan");
					const summ = el("summary", "board-title");
					summ.appendChild(el("span", "twisty", "›"));
					summ.appendChild(el("span", "board-name", `Off-plan calls (${orphans.length})`));
					det.appendChild(summ);
					const list = el("ul", "call-list");
					for (const cid of orphans) list.appendChild(callRow(cid));
					det.appendChild(list);
					rows.push(det);
				}
				boardEl.replaceChildren(head, ...rows);
				markCards();
				scrollMaybe(true);
				break;
			}
			case "plan-progress": {
				ensureSegment();
				/** @type {any[]} */ const tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
				const at = tasks.findIndex((t) => t.status === "now");
				const done = tasks.filter((t) => t.status === "done").length;
				const wasOpen = !!stripEl?.open;
				if (!stripEl || !stripEl.isConnected) {
					stripEl = el("details", "plan-strip");
					(runEl ?? timeline).prepend(stripEl);
					const bubble = runEl?.querySelector(".step.task");
					if (bubble) bubble.after(stripEl);
				}
				stripEl.open = wasOpen;
				const head = el("summary", "strip-head");
				head.appendChild(el("span", "twisty", "›"));
				head.appendChild(el("span", "strip-count", `${done} of ${tasks.length} done`));
				head.appendChild(el("span", "strip-now", at >= 0 ? `Task ${at + 1}: ${tasks[at].title}` : done === tasks.length ? "All tasks done" : ""));
				const bar = el("div", "strip-bar");
				for (const t of tasks) bar.appendChild(el("span", `strip-cell ${t.status}`));
				const list = el("ol", "strip-list");
				const marks = /** @type {Record<string, string>} */ ({ done: "✓", now: "▸", aside: "↷", later: "○" });
				for (const t of tasks) {
					const li = el("li", `strip-task ${t.status}`);
					li.appendChild(el("span", "strip-mark", marks[t.status] ?? "○"));
					li.appendChild(el("span", "", `${t.title}${t.status === "aside" ? " (set aside, comes back later)" : ""}`));
					list.appendChild(li);
				}
				stripEl.replaceChildren(head, bar, list);
				// The work that follows belongs to this task: a heading in the flow says so.
				if (at >= 0 && tasks[at].id !== stripNow) {
					stripNow = tasks[at].id;
					add(el("div", "step task-heading", `Task ${at + 1} of ${tasks.length}: ${tasks[at].title}`));
				}
				break;
			}
			case "task-progress": {
				ensureSegment();
				// Progress is a live snapshot — update one card in place rather
				// than stacking a new card per update.
				const fresh = !progressEl || !progressEl.isConnected;
				const card = fresh ? el("div", "step progress") : progressEl;
				card.replaceChildren();
				card.appendChild(el("div", "progress-objective", msg.objective || "Progress"));
				/** @param {string} label @param {string[] | undefined} items */
				const section = (label, items) => {
					if (!items?.length) return;
					const wrap = el("div", "progress-section");
					wrap.appendChild(el("div", "progress-label", label));
					const list = el("ul", "progress-list");
					for (const item of items) list.appendChild(el("li", "", item));
					wrap.appendChild(list);
					card.appendChild(wrap);
				};
				section("Done", msg.completed);
				section("In progress", msg.inProgress);
				section("Next", msg.next);
				section("Blockers", msg.blockers);
				if (fresh) {
					progressEl = card;
					add(card);
				} else {
					// Keep the card at the current position across segments.
					/** @type {any} */ const target = runGroup?.querySelector(".group-body") ?? runEl ?? timeline;
					if (card.parentNode !== target) add(card);
					else {
						scrollMaybe(true);
						persist();
					}
				}
				break;
			}
			case "mode-blocked": {
				ensureSegment();
				const card = el("div", "step mode-blocked");
				card.appendChild(
					el("div", "mb-label", `Writes are disabled in ${msg.mode === "plan" ? "Plan" : "Ask"} mode.`),
				);
				const btn = el("button", "perm-btn allow", "Switch to Code");
				btn.addEventListener("click", () => {
					vscode.postMessage({ type: "setMode", mode: "code" });
					card.remove();
				});
				card.appendChild(btn);
				add(card);
				break;
			}
			case "loop-detected":
				add(el("div", "step info", `⏹ Stopped: \`${msg.tool}\` repeated ${msg.count}× — the model was looping.`));
				settlePending("Interrupted");
				setRunning(false);
				stopTimer();
				closeGroup("Stopped · worked for");
				setStatus("Stopped (loop detected)");
				break;
			case "info": {
				ensureSegment();
				// Collapse consecutive compaction notices into the last one — a
				// long run can fire one per turn and bury the real timeline.
				const compact = msg.meta?.kind === "context_compaction";
				const harnessLine = msg.meta?.kind === "harness";
				/** @type {any} */ const target = runGroup?.querySelector(".group-body") ?? runEl ?? timeline;
				if (compact && lastCompactEl && target.lastElementChild === lastCompactEl) {
					lastCompactEl.textContent = `ⓘ ${msg.text}`;
					scrollMaybe(true);
					persist();
					break;
				}
				const n = el("div", harnessLine ? "step info harness" : "step info");
				n.append(...refNodes(`${harnessLine ? "kronyx plan — " : "ⓘ "}${msg.text}`));
				if (compact) lastCompactEl = n;
				add(n);
				break;
			}
			case "file-changed": {
				ensureSegment();
				groupStats.added += msg.added || 0;
				groupStats.removed += msg.removed || 0;
				if ((msg.added || 0) + (msg.removed || 0) > 0) groupStats.files.add(msg.path);
				runStats.files.set(msg.path, { added: msg.added || 0, removed: msg.removed || 0 });
				runStats.edits.push({ turn: iterMax ? iterMax - iterMin + 1 : 0, path: msg.path, kind: msg.kind, added: msg.added || 0, removed: msg.removed || 0, by: msg.by, counted: msg.added !== undefined || msg.removed !== undefined });
				updateGroupTitle("Working for");
				const pending = takePending(msg.path);
				if (msg.diff || pending) {
					// Edit calls resolve their preview card in place; standalone writes get a new card.
					const card = pending ?? el("details", "diff-editor");
					fillEditorCard(card, { ...msg, status: msg.diff ? "" : "No changes", cls: msg.diff ? "" : "muted" });
					if (!pending) add(card);
					break;
				}
				const row = el("div", "step file");
				row.appendChild(el("span", "file-name", `${msg.kind === "created" ? "✚" : msg.kind === "deleted" ? "✖" : "✎"} ${msg.path}`));
				if (msg.by) row.appendChild(el("span", "file-by muted", msg.by === "harness" ? "by the harness" : "by a shell command"));
				if (msg.added || msg.removed) {
					const stats = el("span", "file-stats");
					if (msg.added) stats.appendChild(el("span", "stat-add", `+${msg.added}`));
					if (msg.removed) stats.appendChild(el("span", "stat-del", `−${msg.removed}`));
					row.appendChild(stats);
				}
				row.appendChild(fileActions(msg.path, row));
				add(row);
				break;
			}
			case "harness-step": {
				// What the harness did on its own (read the project, built after an edit, read the errors, ran a check),
				// shown like a tool call: a title, its verdict, and the detail on expand.
				ensureSegment();
				const verdict = msg.ok === true ? "ok" : msg.ok === false ? "error" : "";
				const card = el(msg.detail ? "details" : "div", `step tool harness-step${verdict ? ` ${verdict}` : ""}`);
				const summary = el(msg.detail ? "summary" : "div", msg.detail ? "" : "harness-step-row");
				if (msg.detail) summary.appendChild(el("span", "twisty", "›"));
				summary.appendChild(el("span", "tool-name harness-badge", "harness"));
				summary.appendChild(el("span", "tool-arg", msg.title));
				const hstat = el("span", "tool-status");
				if (msg.durationMs) hstat.appendChild(el("span", "tool-dur", fmtMs(msg.durationMs)));
				if (msg.ok !== undefined) hstat.appendChild(el("span", `act-pill ${msg.ok ? "ok" : "err"}`, msg.ok ? "Passed" : "Failed"));
				summary.appendChild(hstat);
				card.appendChild(summary);
				if (msg.detail) card.appendChild(el("pre", "io", msg.detail));
				add(card);
				break;
			}
			case "plan-table": {
				// The whole plan each time it changes: one row per live task, its steps, what it covers, its checks.
				// The newest table stays open; earlier ones collapse to their one-line summary.
				ensureSegment();
				for (const prev of document.querySelectorAll("details.plan-table[open]")) /** @type {any} */ (prev).open = false;
				const card = el("details", "step plan-table");
				card.open = true;
				const summary = el("summary");
				summary.appendChild(el("span", "twisty", "›"));
				summary.appendChild(el("span", "tool-name harness-badge", "plan"));
				const tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
				const added = tasks.filter((/** @type {any} */ t = undefined) => t.by === "harness").length;
				summary.appendChild(el("span", "tool-arg", `Plan ${msg.version > 1 ? `v${msg.version}` : ""} — ${tasks.length} task${tasks.length === 1 ? "" : "s"}${added ? ` (${added} added by the harness)` : ""}${msg.superseded ? ` · ${msg.superseded} superseded` : ""}`.replace("Plan  —", "Plan —")));
				card.appendChild(summary);
				const wrap = el("div", "plan-table-wrap");
				const table = el("table", "plan-grid");
				const head = el("tr");
				for (const h of ["Task", "Steps", "Covers", "Checks", "After"]) head.appendChild(el("th", "", h));
				table.appendChild(el("thead")).appendChild(head);
				const body = el("tbody");
				const mark = (/** @type {string} */ status = "") => (status === "done" ? "✓" : status === "in_progress" ? "▸" : status === "blocked" || status === "failed" ? "✗" : "○");
				for (const t of tasks) {
					const row = el("tr", `plan-row ${t.status}`);
					const name = el("td", "plan-task");
					name.appendChild(el("span", "plan-id", t.id));
					name.appendChild(el("span", "plan-title", t.title));
					const meta = el("div", "plan-meta");
					meta.appendChild(el("span", `plan-status ${t.status}`, String(t.status).replace("_", " ")));
					if (t.by === "harness") meta.appendChild(el("span", "plan-by", "added by harness"));
					if (t.by === "split") meta.appendChild(el("span", "plan-by", "split off by harness"));
					name.appendChild(meta);
					row.appendChild(name);
					const steps = el("td", "plan-steps");
					const ol = el("ol");
					for (const st of t.steps || []) {
						const li = el("li", `plan-step ${st.status}`);
						li.appendChild(el("span", "plan-mark", mark(st.status)));
						li.appendChild(el("span", "", st.text));
						ol.appendChild(li);
					}
					steps.appendChild(ol);
					row.appendChild(steps);
					row.appendChild(el("td", "plan-covers", (t.covers || []).join(", ") || "—"));
					const checks = el("td", "plan-checks");
					const ul = el("ul");
					for (const c of t.checks || []) ul.appendChild(el("li", "", c));
					if (t.acceptance) ul.appendChild(el("li", "plan-accept", `acceptance: ${t.acceptance}`));
					if (!ul.childNodes.length) checks.textContent = "—";
					else checks.appendChild(ul);
					row.appendChild(checks);
					row.appendChild(el("td", "plan-after", (t.dependsOn || []).join(", ") || "—"));
					body.appendChild(row);
				}
				table.appendChild(body);
				wrap.appendChild(table);
				card.appendChild(wrap);
				add(card);
				break;
			}
			case "check": {
				ensureSegment();
				if (msg.ok) runStats.checksPassed++;
				else runStats.checksFailed++;
				const card = el("details", `step tool ${msg.ok ? "ok" : "error"}`);
				card.open = !msg.ok;
				const summary = el("summary");
				summary.appendChild(el("span", "twisty", "›"));
				summary.appendChild(el("span", "tool-name", "check"));
				summary.appendChild(el("span", "tool-arg", msg.command));
				const cstat = el("span", "tool-status");
				cstat.appendChild(el("span", `act-pill ${msg.ok ? "ok" : "err"}`, msg.ok ? "Passed" : "Failed"));
				summary.appendChild(cstat);
				card.appendChild(summary);
				if (msg.output) card.appendChild(el("pre", "io", msg.output));
				add(card);
				break;
			}
			case "permission-request": {
				ensureSegment();
				const row = el("div", "step permission");
				row.dataset.permId = msg.id;
				// The ask owns the work card by callId when it carries one; the
				// path/command key stays as fallback for callId-less events.
				const permKey = msg.callId ?? (msg.tool === "run_command" ? `c:${String(msg.path || "").trim()}` : `p:${normPath(String(msg.path || ""))}`);
				row.dataset.permKey = permKey;
				permPending.add(permKey);
				refreshPhase();
				// tool-started may have raced ahead of the ask — hold its card
				// (hide, never remove) so allow is a reveal, not a repaint.
				const held0 = heldCard(permKey);
				if (held0) {
					held0.hidden = true;
					held0.dataset.permHeld = "1";
					if (openToolCard === held0) openToolCard = null;
				}
				/** @type {Record<string, string>} */ const titles = { run_command: "Run a command?", memory_write: "Save a fact?", edit_file: "Edit file?", file_editor: "Edit file?", write_file: "Write file?" };
				row.appendChild(el("div", "perm-title", titles[msg.tool] || "Apply changes?"));
				const card = el("div", "perm-card");
				const commandHead = el("div", "perm-command-head");
				commandHead.appendChild(el("div", "perm-label", msg.tool === "run_command" ? "Command" : msg.tool === "memory_write" ? "Fact" : "Path"));
				if (msg.tool === "run_command") {
					const copy = el("button", "perm-copy");
					copy.type = "button";
					copy.title = "Copy command";
					copy.setAttribute("aria-label", "Copy command");
					copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
					copy.addEventListener("click", async (/** @type {any} */ e = undefined) => {
						e.stopPropagation();
						try {
							await navigator.clipboard.writeText(String(msg.path || ""));
							copy.classList.add("copied");
							copy.title = "Copied";
							setTimeout(() => {
								copy.classList.remove("copied");
								copy.title = "Copy command";
							}, 1400);
						} catch {
							copy.title = "Copy failed";
						}
					});
					commandHead.appendChild(copy);
				}
				card.appendChild(commandHead);
				/** @type {any} */ let editedPath;
				if (msg.tool === "save_plan") {
					// Editable target — the detected plan dir is prefilled; the user may
					// point the save anywhere inside the workspace.
					const pathInput = el("input", "perm-body perm-path-input");
					pathInput.type = "text";
					pathInput.value = String(msg.path || "");
					pathInput.spellcheck = false;
					card.appendChild(pathInput);
					editedPath = () => pathInput.value.trim();
				} else {
					card.appendChild(el("code", "perm-body", msg.path));
				}
				if (msg.diff) card.appendChild(renderEditorDiff(msg.diff, msg.path));
				const btns = el("div", "perm-btns");
				const resolve = (/** @type {any} */ decision = undefined, /** @type {any} */ label = undefined) => {
					vscode.postMessage({ type: "permissionResponse", id: msg.id, decision, ...(editedPath ? { path: editedPath() } : {}) });
					btns.remove();
					card.appendChild(el("span", "perm-decision", label));
					settlePerm(row, decision !== "deny");
				};
				const wrap = el("div", "perm-allow-wrap");
				const allowBtn = el("button", "perm-btn allow", "Allow");
				allowBtn.addEventListener("click", () => resolve("allow", "✓ allowed"));
				const dropBtn = el("button", "perm-btn allow drop");
				dropBtn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
				const menu = el("div", "perm-menu");
				menu.hidden = true;
				for (const [d, label] of [
					["alwaysTool", "Always allow this tool"],
					["alwaysRule", "Always allow this (saved)"],
					["always", "Allow all this session"],
				]) {
					const item = el("button", "perm-menu-item", label);
					item.addEventListener("click", () => {
						menu.hidden = true;
						resolve(d, `✓ ${label.toLowerCase()}`);
					});
					menu.appendChild(item);
				}
				dropBtn.addEventListener("click", (/** @type {any} */ e = undefined) => {
					e.stopPropagation();
					menu.hidden = !menu.hidden;
				});
				document.addEventListener("click", () => (menu.hidden = true));
				wrap.appendChild(allowBtn);
				wrap.appendChild(dropBtn);
				wrap.appendChild(menu);
				const wand = el("button", "perm-btn perm-wand");
				wand.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 19 6v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3Z"/><path d="m9 12 2 2 4-4"/></svg>';
				wand.title = "Always allow this tool";
				wand.addEventListener("click", () => resolve("alwaysTool", "✓ always allow this tool"));
				const rejectBtn = el("button", "perm-btn deny", "Reject");
				rejectBtn.addEventListener("click", () => resolve("deny", "✗ rejected"));
				btns.appendChild(wand);
				btns.appendChild(wrap);
				btns.appendChild(rejectBtn);
				card.appendChild(btns);
				row.appendChild(card);
				add(row);
				break;
			}
			case "permission-response": {
				const row = timeline.querySelector(`[data-perm-id="${msg.id}"]`);
				if (row && !row.querySelector(".perm-decision")) {
					row.querySelector(".perm-btns")?.remove();
					const card = row.querySelector(".perm-card") || row;
					card.appendChild(el("span", "perm-decision", msg.decision === "deny" ? "✗ denied" : `✓ ${msg.decision}`));
					settlePerm(row, msg.decision !== "deny");
				}
				break;
			}
			case "plan-ready": {
				// The deliverable — keep it top-level, not folded into the work group.
				lastPlanPath = msg.path || lastPlanPath;
				closeGroup("Finished · worked for");
				const card = el("div", "step plan-ready");
				card.appendChild(el("div", "perm-title", "Plan ready"));
				card.appendChild(el("code", "perm-body", msg.path));
				const btns = el("div", "perm-btns");
				const review = el("button", "perm-btn allow", "Review plan");
				review.addEventListener("click", () => vscode.postMessage({ type: "openFile", path: msg.path }));
				const impl = el("button", "perm-btn deny", "Start implementation");
				impl.className = "perm-btn allow";
				impl.addEventListener("click", () => vscode.postMessage({ type: "implementPlan", path: msg.path }));
				btns.appendChild(review);
				btns.appendChild(impl);
				card.appendChild(btns);
				add(card);
				break;
			}
			case "model-call": {
				const row = el("div", "step info model-call");
				const head = el("div", "model-call-head");
				const label = el("span", "model-call-label", `Model call · turn ${msg.turn}${msg.purpose ? ` · ${msg.purpose}` : ""} · ${Array.isArray(msg.messages) ? msg.messages.length : 0} messages`);
				const btn = el("button", "tool-io-btn", "ⓘ");
				btn.type = "button";
				btn.title = "Show what was sent to the model, and its reply";
				const pane = el("div", "tool-io");
				pane.hidden = true;
				if (msg.system) {
					pane.appendChild(el("div", "tool-io-label", "System"));
					pane.appendChild(el("pre", "io", ioText(msg.system)));
				}
				// The request as sent: the messages, unformatted, exactly as the harness built them.
				const requestJson = JSON.stringify({ messages: msg.messages ?? [], ...(msg.tools ? { tools: msg.tools } : {}) }, null, 2);
				pane.appendChild(copyLabel("Request (as sent)", requestJson, "Copy request"));
				pane.appendChild(el("pre", "io", requestJson));
				const replyBox = el("div", "model-reply");
				pane.appendChild(replyBox);
				btn.addEventListener("click", (/** @type {any} */ ev) => {
					ev.preventDefault();
					pane.hidden = !pane.hidden;
				});
				head.append(label, btn);
				row.append(head, pane);
				modelRows.push({ row, label, replyBox, replied: false });
				add(row);
				break;
			}
			case "model-reply": {
				const entry = [...modelRows].reverse().find((r) => !r.replied);
				if (!entry) break;
				entry.replied = true;
				const u = msg.usage;
				if (u) entry.label.textContent += ` · ${u.inputTokens} in / ${u.outputTokens} out tokens`;
				// The response as received, unformatted.
				const responseJson = JSON.stringify(msg.response ?? { text: msg.text, toolCalls: msg.toolCalls }, null, 2);
				entry.replyBox.appendChild(copyLabel("Response (as received)", responseJson, "Copy response"));
				entry.replyBox.appendChild(el("pre", "io", responseJson));
				break;
			}
			case "usage":
				usage = {
					inputTokens: msg.inputTokens,
					outputTokens: msg.outputTokens,
					cacheReadTokens: msg.cacheReadTokens || 0,
					cacheWriteTokens: msg.cacheWriteTokens || 0,
					reasoningTokens: msg.reasoningTokens || 0,
					totalCost: msg.totalCost || 0,
					iteration: msg.iteration || 0,
					contextMsgs: msg.contextMsgs || 0,
					contextBudget: msg.contextBudget || 0,
					requestTokens: msg.requestTokens || 0,
					turnOutputTokens: msg.outputTokens >= usage.outputTokens ? msg.outputTokens - usage.outputTokens : msg.outputTokens,
				};
				setStatus("Running...");
				break;
			case "run-finished": {
				retirePaused();
				const stopped = msg.status === "stopped" || msg.status === "interrupted";
				const pausedRun = msg.status === "paused";
				// Fold the run's steps into one expandable line before the result card.
				closeGroup(stopped ? "Stopped · worked for" : "Finished · worked for");
				const secs = startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
				const resolution = resolutionSummary();
				const issues = resolution.unresolvedFails; // tool errors still unresolved at the end (builds and tests are not failures)
				settlePending("Interrupted");
				// Zero-diff churn (binary/.pyc) isn't a meaningful change.
				// Per file: the host's net change since the run started where it has one (file-tool writes); for a file
				// only shell commands or the harness changed, the sum of those turns' changes.
				const files = runFiles(msg.files, runStats.edits).filter((/** @type {any} */ f = undefined) => f.added + f.removed > 0);
				const added = files.reduce((a, f) => a + f.added, 0);
				const removed = files.reduce((a, f) => a + f.removed, 0);
				const card = el("div", `step done result-card${stopped ? " stopped" : ""}${pausedRun ? " paused" : ""}${issues ? " has-issues" : ""}`);
				const title = el("div", "result-title");
				title.appendChild(el("span", stopped ? "stop-circle" : pausedRun ? "pause-circle" : "check-circle", stopped ? "■" : pausedRun ? "⏸" : "✓"));
				title.appendChild(el("span", "result-heading", stopped ? "Stopped" : pausedRun ? (msg.questions?.length ? "Waiting for your answer" : "Paused") : msg.status === "completed" || msg.status === "success" ? "Task completed" : `Finished (${msg.status})`));
				const pill = stopped
					? el("span", "status-pill stopped", "Stopped")
					: pausedRun
						? el("span", "status-pill paused", "Paused")
						: issues
							? el("span", "status-pill warn", `${issues} issue${issues > 1 ? "s" : ""}`)
							: el("span", "status-pill completed", "Completed");
				pill.style.marginLeft = "auto";
				title.appendChild(pill);
				card.appendChild(title);
				// What the run accomplished comes first: each requirement met or not, and why not. Everything else
				// (counts, issues, timings, changes by turn) sits in the details button below.
				const reqsMet = Array.isArray(msg.outcome?.requirements) ? msg.outcome.requirements : [];
				if (reqsMet.length) card.appendChild(renderRequirements(reqsMet));
				if (msg.text) {
					const rs = el("div", "result-summary");
					const md = renderMd(msg.text);
					chipify(md);
					linkifyPaths(md);
					rs.appendChild(md);
					card.appendChild(rs);
				}
				// Details: one small button, collapsed by default.
				const steps = iterMax ? iterMax - iterMin + 1 : msg.iterations;
				const bits = [secs ? `${secs}s` : "", `${steps} step${steps === 1 ? "" : "s"}`, files.length ? `${files.length} file${files.length > 1 ? "s" : ""} changed` : "", issues ? `${issues} tool error${issues > 1 ? "s" : ""}` : "", runStats.refused ? `${runStats.refused} refused` : ""].filter(Boolean);
				const detailsBox = el("div", "result-details");
				detailsBox.hidden = true;
				const toggle = el("button", "result-details-toggle", `▸ Run details · ${bits.join(" · ")}`);
				toggle.addEventListener("click", () => {
					detailsBox.hidden = !detailsBox.hidden;
					toggle.textContent = `${detailsBox.hidden ? "▸" : "▾"} Run details · ${bits.join(" · ")}`;
				});
				card.appendChild(toggle);
				if (issues) detailsBox.appendChild(el("div", "result-issues", `${issues} tool error${issues > 1 ? "s" : ""} still unresolved: ${resolution.unresolvedKeys.slice(0, 5).join(", ")}${resolution.unresolvedKeys.length > 5 ? "…" : ""} — expand the cards above to inspect.`));
				if (runStats.buildRuns) detailsBox.appendChild(el("div", "result-resolved", `${runStats.buildRuns} build/test run${runStats.buildRuns > 1 ? "s" : ""}, ${runStats.buildRed} red along the way — the work in progress, not failures. Requirements above show what is met at the end.`));
				if (runStats.refused) detailsBox.appendChild(el("div", "result-resolved", `${runStats.refused} call${runStats.refused > 1 ? "s" : ""} refused by harness policy — the calls never executed, so there is nothing to resolve; the refusals themselves are the enforcement.`));
				const blocked = boardActive ? [...boardTasks.values()].filter((t) => t.status === "blocked").length : 0;
				if (blocked) detailsBox.appendChild(el("div", "result-issues blocked", `${blocked} plan task${blocked > 1 ? "s" : ""} could not be completed this run — see the plan card above.`));
				if (msg.outcome) detailsBox.appendChild(renderOutcome(msg.outcome, { requirements: false }));
				const stats = el("div", "result-stats");
				const stat = (/** @type {any} */ val = undefined, /** @type {any} */ cls = undefined, /** @type {any} */ label = undefined) => {
					const d = el("div", "result-stat");
					d.appendChild(el("b", cls, String(val)));
					d.appendChild(el("span", "muted", label));
					return d;
				};
				// Diff stats belong to code/agent runs — a plan or ask run reports
				// checks and the plan link instead of empty +0/−0 counters.
				const showDiff = mode !== "plan" && mode !== "ask";
				if (showDiff && files.length) stats.appendChild(stat(files.length, "", `File${files.length > 1 ? "s" : ""} changed`));
				if (showDiff && (added || removed)) {
					stats.appendChild(stat(`+${added}`, "stat-add", "Lines added"));
					stats.appendChild(stat(`−${removed}`, "stat-del", "Lines removed"));
				}
				if (runStats.checksPassed) stats.appendChild(stat(runStats.checksPassed, "", "Checks passed"));
				if (issues) stats.appendChild(stat(issues, "stat-del", "Tool errors"));
				detailsBox.appendChild(stats);
				if (showDiff && runStats.edits.length) detailsBox.appendChild(renderEditsByTurn(runStats.edits));
				const foot = el("div", "result-foot muted");
				foot.textContent = `${secs ? `${secs}s · ` : ""}${steps} step(s)`;
				if (lastPlanPath) {
					const link = el("button", "plan-link", `plan · ${lastPlanPath.split("/").pop()}`);
					link.title = lastPlanPath;
					link.addEventListener("click", () => vscode.postMessage({ type: "openFile", path: lastPlanPath }));
					foot.appendChild(document.createTextNode(" · "));
					foot.appendChild(link);
				}
				detailsBox.appendChild(foot);
				card.appendChild(detailsBox);
				// User feedback — the semantic judgement behavioral signals cannot
				// measure. Thumbs post back keyed by the run's own identity (stamped
				// at finish time); the rated state restores on replay via run-rated.
				if (msg.runId) {
					const rate = el("div", "result-rate");
					rate.dataset.runId = msg.runId;
					const rateLabel = el("span", "muted", "Rate this result");
					const thumb = (rating, glyph, title) => {
						const b = el("button", `rate-btn rate-${rating}`, glyph);
						b.title = title;
						b.dataset.rating = rating;
						b.addEventListener("click", () => {
							vscode.postMessage({ type: "rateRun", runId: msg.runId, rating, providerId: msg.providerId, modelId: msg.modelId });
						});
						return b;
					};
					rate.appendChild(rateLabel);
					rate.appendChild(thumb("positive", "👍", "Good result"));
					rate.appendChild(thumb("negative", "👎", "Bad result"));
					card.appendChild(rate);
				}
				// Close the work group first so the card lands at top level —
				// otherwise it is swallowed into the just-collapsed group.
				closeGroup(stopped ? "Stopped · worked for" : "Finished · worked for");
				add(card);
				// A question-pause is interactive: parse the model's final text into a
				// survey — option chips where choices exist, free text otherwise. The
				// answers compose a message that resumes the run.
				if (pausedRun && /^Paused \(question/.test(String(msg.text ?? ""))) {
					// Structured ask_user questions render as-is; the heuristic text
					// parse is only the fallback for models that ignore the tool.
					const structured = Array.isArray(msg.questions) && msg.questions.length
						? msg.questions.map((q) => ({ text: String(q.question ?? ""), options: Array.isArray(q.options) ? q.options : inferOptions(String(q.question ?? "")) }))
						: [];
					const questions = structured.length ? structured : parseQuestions(lastAssistantText);
					if (questions.length) add(buildSurvey(questions));
				}
				// A completed run's next steps are one-click continuations: the model's
				// structured suggestions plus harness-derived blocked work, as chips.
				if (!stopped && !pausedRun && Array.isArray(msg.suggestions) && msg.suggestions.length) add(buildSuggestions(msg.suggestions));
				setRunning(false);
				stopTimer();
				setStatus(stopped ? "Stopped" : pausedRun ? "Paused" : `Done (${msg.status})`);
				break;
			}
			case "run-rated": {
				// Restore/confirm the rated state on the matching result card —
				// replay ordering guarantees the card exists by now.
				const rateBlock = document.querySelector(`.result-rate[data-run-id="${CSS.escape(String(msg.runId ?? ""))}"]`);
				if (rateBlock) {
					rateBlock.querySelectorAll(".rate-btn").forEach((b) => {
						const mine = b.dataset.rating === msg.rating;
						b.classList.toggle("selected", mine);
						b.disabled = true;
					});
					const note = el("span", "rate-thanks muted", msg.rating === "positive" ? "— rated good" : "— rated bad");
					if (!rateBlock.querySelector(".rate-thanks")) rateBlock.appendChild(note);
				}
				break;
			}
			case "run-stalled":
				stalledIdle = msg.idleMs;
				refreshPhase();
				break;
			case "run-failed": {
				const card = el("div", "step failed");
				card.appendChild(el("div", "label", "Run failed"));
				card.appendChild(el("div", "body", msg.error));
				retirePaused();
				settlePending("Interrupted");
				setRunning(false);
				stopTimer();
				closeGroup("Failed · worked for");
				add(card);
				setStatus("Failed");
				break;
			}
			case "run-paused": {
				// The agent is parked at its step cap with its context intact:
				// Continue resumes it on the same agent, Stop finalizes the run.
				settlePending("Interrupted");
				setRunning(false);
				stopTimer();
				const card = el("div", "step paused-card");
				card.appendChild(el("div", "label", "Paused at step limit"));
				card.appendChild(el("div", "body", `Paused after ${iterMax ? iterMax - iterMin + 1 : msg.iterations} steps — the agent's context is kept.`));
				const actions = el("div", "result-actions paused-actions");
				const cont = el("button", "continue-btn", "Continue");
				cont.addEventListener("click", () => {
					actions.remove();
					setRunning(true);
					setStatus("Running...");
					startTimer();
					vscode.postMessage({ type: "resumeRun" });
				});
				const stopBtnPaused = el("button", "stop-btn", "Stop");
				stopBtnPaused.addEventListener("click", () => vscode.postMessage({ type: "stop" }));
				actions.append(cont, stopBtnPaused);
				card.appendChild(actions);
				closeGroup("Paused · worked for");
				add(card);
				setStatus("Paused");
				break;
			}
		}
	};

	/* ---------- question survey — a paused-for-question run becomes interactive ---------- */
	// Parse user-directed questions out of the model's final text: numbered or
	// bulleted lines containing "?", with lettered sub-options when present and
	// yes/no chips for closed questions. Free text is always available.
	const inferOptions = (/** @type {any} */ questionText = undefined) =>
		/^(should|do|does|is|are|can|could|will|would|shall|may)\b/i.test(String(questionText ?? "")) ? ["Yes", "No"] : [];
	const parseQuestions = (/** @type {any} */ text = undefined) => {
		const lines = String(text ?? "").split("\n");
		const questions = /** @type {any[]} */ ([]);
		let current = /** @type {any} */ (null);
		const flush = () => { if (current) questions.push(current); current = null; };
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line) continue;
			const num = line.match(/^(\d+)[.)]\s+(.+)/);
			if (num && num[2].includes("?")) {
				flush();
				current = { text: num[2].trim(), options: /** @type {string[]} */ ([]) };
				continue;
			}
			if (current) {
				const opt = line.match(/^\(?([a-eA-E])[.)]\s+(.+)/);
				if (opt && current.options.length < 6) {
					current.options.push(opt[2].trim());
					continue;
				}
				// unnumbered continuation ending in ? merges into the question text
				if (!current.options.length && line.endsWith("?") && current.text.length < 200) current.text += " " + line;
				continue;
			}
			const bare = line.match(/^[-*•]\s+(.+\?)\s*$/) || line.match(/^(.{12,300}\?)\s*$/);
			if (bare) {
				flush();
				current = { text: bare[1].trim(), options: [] };
			}
		}
		flush();
		// closed questions get yes/no quick chips unless they already have options
		for (const q of questions) {
			if (!q.options.length) q.options = inferOptions(q.text);
		}
		return questions.slice(0, 6);
	};

	// Next-step chips under a completion card: clicking sends the step as a new task.
	const buildSuggestions = (/** @type {any} */ suggestions = undefined) => {
		const card = el("div", "step qa-survey next-steps");
		card.appendChild(el("div", "qa-title", "Suggested next steps — pick one, or type in the composer as usual"));
		const chips = el("div", "qa-chips");
		for (const s of suggestions) {
			const label = String(s ?? "");
			if (!label) continue;
			const chip = el("button", "qa-chip", label.length > 72 ? `${label.slice(0, 69)}…` : label);
			chip.title = label;
			chip.addEventListener("click", () => {
				card.remove();
				vscode.postMessage(cloudEnv ? { type: "runCloud", task: label, mode } : { type: "run", task: label, mode, pick: { modelId, profile: modelProfile }, engine, autonomy });
			});
			chips.appendChild(chip);
		}
		card.appendChild(chips);
		const dismiss = el("button", "qa-dismiss", "Dismiss");
		dismiss.addEventListener("click", () => card.remove());
		card.appendChild(dismiss);
		return card;
	};
	const buildSurvey = (/** @type {any} */ questions = undefined) => {
		const card = el("div", "step qa-survey");
		card.appendChild(el("div", "qa-title", "The agent is asking — answer below, or type in the composer as usual"));
		const fields = questions.map((/** @type {any} */ q = undefined, /** @type {any} */ i = undefined) => {
			const wrap = el("div", "qa-field");
			wrap.appendChild(el("div", "qa-q", `${i + 1}. ${q.text}`));
			const input = /** @type {HTMLInputElement} */ (el("input", "qa-input"));
			input.type = "text";
			input.placeholder = q.options.length ? "or type your own answer…" : "type your answer…";
			if (q.options.length) {
				const chips = el("div", "qa-chips");
				for (const opt of q.options) {
					const chip = el("button", "qa-chip", opt.length > 60 ? `${opt.slice(0, 57)}…` : opt);
					chip.title = opt;
					chip.addEventListener("click", () => {
						const was = chip.classList.contains("selected");
						chips.querySelectorAll(".qa-chip").forEach((c) => c.classList.remove("selected"));
						if (!was) {
							chip.classList.add("selected");
							input.value = opt;
						} else input.value = "";
						input.dispatchEvent(new Event("input"));
					});
					chips.appendChild(chip);
				}
				wrap.appendChild(chips);
			}
			wrap.appendChild(input);
			return { q, input, wrap };
		});
		for (const f of fields) card.appendChild(f.wrap);
		const actions = el("div", "qa-actions");
		const submitBtn = el("button", "continue-btn", "Send answers");
		submitBtn.addEventListener("click", () => {
			const lines = fields.map((f, i) => {
				const answer = f.input.value.trim();
				if (!answer) return null;
				const short = f.q.text.length > 80 ? `${f.q.text.slice(0, 77)}…` : f.q.text;
				return `${i + 1}. ${short} — ${answer}`;
			}).filter(Boolean);
			if (!lines.length) return;
			const text = `Answers to your questions:\n${lines.join("\n")}`;
			card.remove();
			vscode.postMessage(cloudEnv ? { type: "runCloud", task: text, mode } : { type: "run", task: text, mode, pick: { modelId, profile: modelProfile }, engine, autonomy });
		});
		const dismiss = el("button", "qa-dismiss", "Dismiss");
		dismiss.addEventListener("click", () => card.remove());
		actions.append(submitBtn, dismiss);
		card.appendChild(actions);
		return card;
	};

	/* ---------- event queue ---------- */
	// Work cards mount at batch end — an ask in the same batch claims its card
	// before it paints. Approvable cards (permKey-bearing) defer one batch: the
	// ask follows tool.requested by one message, so the next batch resolves
	// them held-or-visible. The timer is only a starvation fallback.
	/** @type {any[]} */ const pendingMounts = [];
	const attachWorkCard = (/** @type {any} */ card = undefined, /** @type {any} */ callId = undefined, /** @type {any} */ permKey = undefined) => {
		const m = { card, callId, permKey, deferred: false };
		pendingMounts.push(m);
		// Mount in event order, right here — hidden when approvable. Deferring
		// the mount to batch end inverted the timeline (work cards landed after
		// the run's result card, worst on replay where history is one batch);
		// hidden cards don't paint, so the ask can still claim them pre-reveal.
		mountCard(m);
	};
	let mountTimer = 0;
	const mountCard = (/** @type {any} */ m = undefined) => {
		if (m.card.isConnected) return;
		// Approvable cards always enter hidden — an ask arriving any number of
		// batches later claims them in place; unclaimed ones reveal next flush.
		if (m.permKey || permPending.has(m.callId)) {
			m.card.hidden = true;
			m.card.dataset.permHeld = "1";
		}
		add(m.card);
	};
	const flushMounts = (/** @type {any} */ all = undefined) => {
		for (let i = pendingMounts.length - 1; i >= 0; i--) {
			const m = pendingMounts[i];
			const claimed = permPending.has(m.callId) || (m.permKey && permPending.has(m.permKey));
			if (m.card.isConnected) {
				// Already mounted (all cards now mount at event time) — the
				// flush only owns the reveal. Claimed holds belong to settlePerm.
				if (!claimed) {
					// Approvable cards stay hidden one extra batch — the ask
					// trails tool.requested by a message and must claim first.
					if (!all && m.permKey && !m.deferred) {
						m.deferred = true;
						continue;
					}
					m.card.hidden = false;
					delete m.card.dataset.permHeld;
				}
				pendingMounts.splice(i, 1);
				continue;
			}
			mountCard(m);
			pendingMounts.splice(i, 1);
		}
		clearTimeout(mountTimer);
		if (pendingMounts.length) mountTimer = setTimeout(() => flushMounts(true), 300);
	};

	// Fold consecutive streaming frames into one apply — the queue is the
	// render throttle, so no per-delta repaint (and no mdTimer).
	const foldEvent = (/** @type {any} */ prev = undefined, /** @type {any} */ next = undefined) => {
		if (prev.type === next.type && (prev.type === "assistant-delta" || prev.type === "reasoning-delta" || prev.type === "tool-output-delta")) {
			return { ...prev, text: String(prev.text || "") + String(next.text || "") };
		}
		return null;
	};

	const applyBatch = (/** @type {any} */ batch = undefined) => {
		for (const m of batch) handleEvent(m);
		flushMounts(false);
	};

	const queue = new (/** @type {any} */ (globalThis)).KronyxRunQueue({ applyBatch, fold: foldEvent });
	window.addEventListener("message", (event) => {
		const msg = event.data;
		// Stale-bundle guard: the host stamps each event with its build id; a
		// panel kept open across a dev rebuild reloads instead of mispainting.
		const build = (/** @type {any} */ (globalThis)).KRONYX_BUILD;
		if (build && msg.build && msg.build !== build) {
			location.reload();
			return;
		}
		// Replay brackets fold the whole stored history into one ordered batch.
		if (msg.type === "replay-start") return queue.setBurst(true);
		if (msg.type === "replay-end") return queue.setBurst(false);
		queue.push(msg);
	});
})();
