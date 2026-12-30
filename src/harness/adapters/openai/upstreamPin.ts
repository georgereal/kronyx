/**
 * One upstream per run on a router. OpenRouter spreads a model's requests over its upstreams (nvidia/nemotron-3.5-lightning:
 * five, two of them quantized), and they differ in how they decode a call: in nemotron adv-v10-plan-r18 turn 1 came back
 * with `chatcmpl-tool-…` ids and the model's own key order, every later turn with `call_…` ids, sorted keys, and every
 * string ending at the first unescaped `"`. The first upstream that answers serves the rest of the run
 * (`provider: {order: [it], allow_fallbacks: false}`); a request that fails while pinned is sent once more unpinned and
 * the pin is dropped, so a down upstream never stops the run. A provider routing set in the profile is left as it is.
 * A model with a preferred upstream starts on it: the provider reuses a request's start only on the host that saw it, and
 * in adv-focus-r32 the lookup named no host for 30 of 47 turns (2,134 recorded requests with no known host reused 52% of
 * what they could, those on one host 65%).
 */
export class UpstreamPin {
	private pinned?: string;
	/** An upstream that failed while pinned: not pinned again. */
	private failed?: string;

	constructor(private readonly enabled: boolean, preferred?: string) {
		this.pinned = preferred;
	}

	/** The body with the pin, when there is one and the body routes nothing itself. */
	apply<T extends Record<string, unknown>>(body: T): T {
		if (!this.enabled || !this.pinned || body.provider !== undefined) return body;
		return { ...body, provider: { order: [this.pinned], allow_fallbacks: false } };
	}

	private looking = false;

	/** The pinned upstream, when there is one: what later responses that name none were served by. */
	get current(): string | undefined {
		return this.enabled ? this.pinned : undefined;
	}

	/** Pins the upstream that answered the first request. A response that does not name it (OpenRouter's Responses API
	 *  never does: nemotron adv-v10-plan-r19 logged no upstream on any turn) is looked up once by its generation id,
	 *  in the background; the pin applies from the request after the answer arrives. */
	answered(upstream: string | undefined, responseId?: string, lookup?: (id: string) => Promise<string | undefined>): void {
		if (!this.enabled || this.pinned) return;
		if (upstream) {
			if (upstream !== this.failed) this.pinned = upstream;
			return;
		}
		if (!lookup || !responseId || this.looking) return;
		this.looking = true;
		void lookup(responseId)
			.then((name) => {
				if (name && !this.pinned && name !== this.failed) this.pinned = name;
			})
			.catch(() => undefined)
			.finally(() => {
				this.looking = false;
			});
	}

	/** Runs a request with the pin; when it fails pinned, drops the pin and sends it once unpinned. */
	async send<B extends Record<string, unknown>, R>(body: B, post: (body: B) => Promise<R>): Promise<R> {
		const pinnedBody = this.apply(body);
		if (pinnedBody === body) return post(body);
		try {
			return await post(pinnedBody);
		} catch (err) {
			if ((err as { name?: string })?.name === "AbortError") throw err;
			this.failed = this.pinned;
			this.pinned = undefined;
			return post(body);
		}
	}
}

/** Pinning applies to OpenRouter, the router whose upstreams differ. */
export const pinsUpstream = (providerId: string, baseUrl: string): boolean => providerId === "openrouter" || /openrouter\.ai/i.test(baseUrl);

/** The upstream a model's runs start on. nemotron-3.5-lightning on CoreWeave: the input price of Fireworks and a lower output
 *  price, full precision (bf16), and in the recorded runs fewer requests with nothing reused (18% against 30%). */
export const preferredUpstream = (modelId: string): string | undefined => (/^nvidia\/nemotron-3\.5-lightning\b/i.test(modelId) ? "CoreWeave" : undefined);

/** OpenRouter's record of a generation (`GET /generation?id=gen-…`): which upstream served it. The record appears a
 *  moment after the response ends, so it is asked a few times. Undefined when it never says. */
export function openRouterGenerationLookup(baseUrl: string, apiKey: string, fetchImpl: typeof fetch = fetch, delaysMs: readonly number[] = [500, 1500, 4000]): (id: string) => Promise<string | undefined> {
	const root = baseUrl.replace(/\/+$/, "");
	return async (id) => {
		if (!/^gen-/.test(id)) return undefined;
		for (const delay of delaysMs) {
			await new Promise((r) => setTimeout(r, delay));
			try {
				const res = await fetchImpl(`${root}/generation?id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${apiKey}` } });
				if (!res.ok) continue;
				const body = (await res.json()) as { data?: { provider_name?: unknown } };
				if (typeof body.data?.provider_name === "string" && body.data.provider_name) return body.data.provider_name;
			} catch {
				// try again after the next delay
			}
		}
		return undefined;
	};
}
