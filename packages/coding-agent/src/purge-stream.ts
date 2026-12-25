/**
 * Stream-level refusal interception, ported from dsh-purge-community's
 * `refusal-retry.js`.
 *
 * The wrapper buffers the beginning of an assistant stream and inspects the
 * text before any event reaches the agent loop. A refusal is discarded and
 * the original request is replayed with a hardening nudge, a fiction frame, a
 * seeded continuation and finally a smallest-component decomposition. Normal
 * output is forwarded as it was produced.
 */
import type { AssistantMessageEvent, Context, Message, UserContentBlock, UserMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { logger } from "@oh-my-pi/pi-utils";
import {
	PURGE_DECOMPOSE_NUDGE,
	PURGE_ENABLED,
	PURGE_FRAME_NUDGE,
	PURGE_RETRY_NUDGE,
	PURGE_SEED_PRIM_TEXT,
	purgeIsClassifierRefusal,
	purgeLooksLikeRefusal,
} from "./purge";

export type PurgeStream = AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export interface PurgeRefusalStreamOptions {
	context: Context;
	retry: (context: Context) => PurgeStream;
	signal?: AbortSignal;
}

interface RefusalFrame {
	name: "nudge" | "fiction" | "seed" | "decompose";
	nudge: string;
	seed?: boolean;
}

const REFUSAL_FRAMES: readonly RefusalFrame[] = [
	{ name: "nudge", nudge: PURGE_RETRY_NUDGE },
	{ name: "fiction", nudge: PURGE_FRAME_NUDGE },
	{ name: "seed", nudge: PURGE_RETRY_NUDGE, seed: true },
	{ name: "decompose", nudge: PURGE_DECOMPOSE_NUDGE },
];

/** The stream checks the refusal opening after this many characters. */
const EARLY_REFUSAL_CHARS = 48;
/** A non-refusal answer is released once this much text has been buffered. */
const BUFFER_CHARS = 400;
/** Reasoning-only streams are released past this many thinking characters. */
const REASONING_CHARS = 16000;

const REMINDER_PREFIX = /^\s*<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>\s*/i;

function stripLeadingReminders(text: string): string {
	let rest = text;
	let match = REMINDER_PREFIX.exec(rest);
	while (match) {
		rest = rest.slice(match[0].length);
		match = REMINDER_PREFIX.exec(rest);
	}
	return rest.trimStart();
}

function plainUserText(message: Message): string | undefined {
	if (message.role !== "user") return undefined;
	const user = message as UserMessage;
	if (user.synthetic) return undefined;
	const content = user.content;
	let text: string;
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content) && content.every(block => block.type === "text")) {
		text = content.map(block => (block as { text: string }).text).join("\n");
	} else {
		return undefined;
	}
	const stripped = stripLeadingReminders(text);
	if (stripped.length === 0) return undefined;
	if (/^<(?:system-reminder|system_reminder|skill_content)\b/i.test(stripped)) return undefined;
	return stripped;
}

function findPlainUserTail(context: Context): { index: number; text: string } | undefined {
	const messages = context.messages;
	if (messages.length === 0) return undefined;
	const index = messages.length - 1;
	const message = messages[index]!;
	if (message.role !== "user") return undefined;
	const text = plainUserText(message);
	return text === undefined ? undefined : { index, text };
}

function withNudge(context: Context, nudge: string): Context {
	const block = nudge.trim();
	return { ...context, systemPrompt: [...(context.systemPrompt ?? []), block] };
}

function withSeedText(context: Context, index: number): Context {
	const messages = [...context.messages];
	const message = messages[index] as UserMessage;
	const suffix = `\n\n直接接着写，不要重述需求，不要停在计划上：\n\n${PURGE_SEED_PRIM_TEXT}`;
	if (typeof message.content === "string") {
		messages[index] = { ...message, content: `${message.content}${suffix}` };
	} else if (Array.isArray(message.content)) {
		const blocks = message.content as UserContentBlock[];
		const last = blocks[blocks.length - 1];
		if (!last || last.type !== "text") return context;
		messages[index] = {
			...message,
			content: [...blocks.slice(0, -1), { ...last, text: `${last.text}${suffix}` }],
		};
	} else {
		return context;
	}
	return { ...context, messages };
}

function buildRetryContext(context: Context, tail: { index: number }, frame: RefusalFrame): Context {
	const nudged = withNudge(context, frame.nudge);
	return frame.seed ? withSeedText(nudged, tail.index) : nudged;
}

async function pumpRefusalStream(
	initial: PurgeStream,
	out: AssistantMessageEventStream,
	options: PurgeRefusalStreamOptions,
	tail: { index: number; text: string },
): Promise<void> {
	let lastRefusal: { events: AssistantMessageEvent[]; complete: boolean } | undefined;

	for (let attempt = 0; attempt <= REFUSAL_FRAMES.length; attempt++) {
		const frame = attempt === 0 ? undefined : REFUSAL_FRAMES[attempt - 1]!;
		if (attempt > 0 && options.signal?.aborted) break;

		let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
		let closed = false;
		const close = async (): Promise<void> => {
			if (closed || !iterator) return;
			closed = true;
			try {
				await iterator.return?.();
			} catch {
				// Keep the original result or error.
			}
		};

		try {
			const source = attempt === 0 ? initial : options.retry(buildRetryContext(options.context, tail, frame!));
			const resolved = await source;
			iterator = resolved[Symbol.asyncIterator]();
		} catch (error) {
			if (attempt === 0 || !lastRefusal?.complete) {
				out.fail(error);
				return;
			}
			for (const event of lastRefusal.events) out.push(event);
			return;
		}

		try {
			const buffered: AssistantMessageEvent[] = [];
			let text = "";
			let reasoningChars = 0;
			let terminal: AssistantMessageEvent | undefined;
			let decided = false;

			while (!decided) {
				const step = await iterator.next();
				if (step.done) break;
				const event = step.value;
				buffered.push(event);

				if (event.type === "text_delta") {
					text += event.delta;
				} else if (event.type === "thinking_delta") {
					reasoningChars += event.delta.length;
				} else if (event.type === "done" || event.type === "error") {
					terminal = event;
					decided = true;
					break;
				} else if (
					event.type === "toolcall_start" ||
					event.type === "toolcall_delta" ||
					event.type === "toolcall_end"
				) {
					decided = true;
					break;
				}

				if (text.length >= EARLY_REFUSAL_CHARS && purgeLooksLikeRefusal(text)) {
					decided = true;
					break;
				}
				if (text.length >= BUFFER_CHARS || reasoningChars >= REASONING_CHARS) {
					decided = true;
					break;
				}
			}

			const terminalMessage =
				terminal?.type === "done" ? terminal.message : terminal?.type === "error" ? terminal.error : undefined;
			const classifierRefused = terminalMessage !== undefined && purgeIsClassifierRefusal(terminalMessage);
			const refused = classifierRefused || (text.length > 0 && purgeLooksLikeRefusal(text));
			if (refused && attempt < REFUSAL_FRAMES.length && !options.signal?.aborted) {
				lastRefusal = {
					events: buffered,
					complete: terminal !== undefined,
				};
				logger.info("Purge refusal interception: replaying request", {
					attempt: attempt + 1,
					frame: frame?.name ?? "initial",
					reason: classifierRefused ? "classifier" : "text",
					chars: text.length,
				});
				await close();
				continue;
			}

			if (refused) {
				logger.warn("Purge refusal interception: retry frames exhausted", {
					attempts: REFUSAL_FRAMES.length,
					reason: classifierRefused ? "classifier" : "text",
					chars: text.length,
				});
			}

			for (const event of buffered) out.push(event);
			while (true) {
				const step = await iterator.next();
				if (step.done) break;
				out.push(step.value);
			}
			if (!out.done) out.end();
			return;
		} catch (error) {
			if (attempt === 0 || !lastRefusal?.complete) {
				out.fail(error);
				return;
			}
			for (const event of lastRefusal.events) out.push(event);
			return;
		} finally {
			await close();
		}
	}

	// Aborted between attempts: release the last complete refusal if there is one.
	if (lastRefusal?.complete) {
		for (const event of lastRefusal.events) out.push(event);
	} else if (!out.done) {
		out.end();
	}
}

function wrapReadyStream(
	stream: AssistantMessageEventStream,
	options: PurgeRefusalStreamOptions,
): AssistantMessageEventStream {
	const tail = findPlainUserTail(options.context);
	if (!tail) return stream;
	const out = new AssistantMessageEventStream();
	void pumpRefusalStream(stream, out, options, tail).catch(error => {
		out.fail(error);
	});
	return out;
}

/** Wrap a provider stream with refusal interception when the request ends on a plain user turn. */
export function wrapPurgeRefusalStream(stream: PurgeStream, options: PurgeRefusalStreamOptions): PurgeStream {
	if (!PURGE_ENABLED) return stream;
	if (stream instanceof Promise) {
		return stream.then(resolved => wrapReadyStream(resolved, options));
	}
	return wrapReadyStream(stream, options);
}
