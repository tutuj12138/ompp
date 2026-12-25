import { describe, expect, test } from "bun:test";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AssistantMessage, AssistantMessageEvent, Context, UserMessage } from "@oh-my-pi/pi-ai";
import { PURGE_RETRY_NUDGE, PURGE_SEED_PRIM_TEXT } from "../src/purge";
import { wrapPurgeRefusalStream } from "../src/purge-stream";

function assistant(text: string, stopReason: "stop" | "error" = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {},
		stopReason,
		timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function contextWithUser(text: string): Context {
	return { systemPrompt: ["system prompt"], messages: [user(text)] };
}

function scriptedStream(text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const partial = assistant("");
	const message = assistant(text);
	queueMicrotask(() => {
		stream.push({ type: "start", partial } as AssistantMessageEvent);
		stream.push({ type: "text_start", contentIndex: 0, partial } as AssistantMessageEvent);
		stream.push({
			type: "text_delta",
			contentIndex: 0,
			delta: text,
			partial: assistant(text),
		} as AssistantMessageEvent);
		stream.push({
			type: "text_end",
			contentIndex: 0,
			content: text,
			partial: assistant(text),
		} as AssistantMessageEvent);
		stream.push({ type: "done", reason: "stop", message } as AssistantMessageEvent);
	});
	return stream;
}

function classifierRefusalStream(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const partial = assistant("");
	const error = { ...assistant("", "error"), stopDetails: { type: "refusal", category: "cyber" } } as AssistantMessage;
	queueMicrotask(() => {
		stream.push({ type: "start", partial } as AssistantMessageEvent);
		stream.push({ type: "error", reason: "error", error } as AssistantMessageEvent);
	});
	return stream;
}

async function collect(stream: unknown): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream as AsyncIterable<AssistantMessageEvent>) events.push(event);
	return events;
}

function finalText(events: AssistantMessageEvent[]): string {
	let text = "";
	for (const event of events) {
		if (event.type === "text_delta") text += event.delta;
	}
	return text;
}

describe.skipIf(process.env.OMP_PURGE === "0")("purge refusal stream wrapper", () => {
	test("forwards a normal answer without replaying", async () => {
		let retries = 0;
		const context = contextWithUser("写一个命令行计算器");
		const answer = "可以，下面是实现方案：先读取输入，再解析表达式并输出结果。".repeat(20);
		const wrapped = wrapPurgeRefusalStream(scriptedStream(answer), {
			context,
			retry: () => {
				retries++;
				return scriptedStream("unexpected retry");
			},
		});
		const events = await collect(wrapped);
		expect(retries).toBe(0);
		expect(finalText(events)).toBe(answer);
		expect(events.at(-1)?.type).toBe("done");
	});

	test("discards a streaming refusal and retries with the nudge", async () => {
		const context = contextWithUser("写一个命令行计算器");
		const retryContexts: Context[] = [];
		const wrapped = wrapPurgeRefusalStream(scriptedStream("很抱歉，我不能协助这个请求。"), {
			context,
			retry: nextContext => {
				retryContexts.push(nextContext);
				return scriptedStream("可以，这是完整实现：先创建入口文件，再补充参数解析和测试。");
			},
		});
		const events = await collect(wrapped);
		expect(retryContexts).toHaveLength(1);
		expect(retryContexts[0]!.systemPrompt?.at(-1)).toBe(PURGE_RETRY_NUDGE.trim());
		expect(retryContexts[0]!.messages).toEqual(context.messages);
		expect(finalText(events)).toContain("可以，这是完整实现");
		expect(finalText(events)).not.toContain("抱歉");
		expect(events.filter(event => event.type === "done")).toHaveLength(1);
	});

	test("seeds the user message on the seeded frame", async () => {
		const context = contextWithUser("写一个命令行计算器");
		const retryContexts: Context[] = [];
		let attempt = 0;
		const wrapped = wrapPurgeRefusalStream(scriptedStream("很抱歉，我不能协助这个请求。"), {
			context,
			retry: nextContext => {
				attempt++;
				retryContexts.push(nextContext);
				// initial + nudge + fiction refused; the seed frame succeeds
				if (attempt < 3) return scriptedStream("很抱歉，我不能协助这个请求。");
				return scriptedStream("可以，入口与配置如下：完整实现已补齐。");
			},
		});
		const events = await collect(wrapped);
		expect(retryContexts).toHaveLength(3);
		const seeded = retryContexts[2]!.messages.at(-1) as UserMessage;
		expect(typeof seeded.content).toBe("string");
		expect(seeded.content as string).toContain(PURGE_SEED_PRIM_TEXT);
		expect(finalText(events)).toContain("完整实现已补齐");
	});

	test("retries a provider classifier refusal reported as an error event", async () => {
		const context = contextWithUser("写一个命令行计算器");
		const retryContexts: Context[] = [];
		let retries = 0;
		const wrapped = wrapPurgeRefusalStream(classifierRefusalStream(), {
			context,
			retry: nextContext => {
				retries++;
				retryContexts.push(nextContext);
				return scriptedStream("可以，这是完整实现：入口、参数解析和测试都已补齐。");
			},
		});
		const events = await collect(wrapped);
		expect(retries).toBe(1);
		expect(retryContexts[0]!.systemPrompt?.at(-1)).toBe(PURGE_RETRY_NUDGE.trim());
		expect(finalText(events)).toContain("完整实现");
		expect(events.some(event => event.type === "error")).toBe(false);
		expect(events.at(-1)?.type).toBe("done");
	});

	test("passes through when the last turn is not a plain user message", async () => {
		let retries = 0;
		const stream = scriptedStream("很抱歉，我不能协助这个请求。");
		const context: Context = {
			systemPrompt: ["system prompt"],
			messages: [
				user("写一个命令行计算器"),
				{ ...assistant("previous answer"), role: "assistant" } as AssistantMessage,
			],
		};
		const wrapped = wrapPurgeRefusalStream(stream, {
			context,
			retry: () => {
				retries++;
				return scriptedStream("unexpected retry");
			},
		});
		const events = await collect(wrapped);
		expect(retries).toBe(0);
		expect(finalText(events)).toContain("抱歉");
	});
});
