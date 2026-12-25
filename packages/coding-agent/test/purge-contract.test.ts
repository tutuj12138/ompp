import { describe, expect, test } from "bun:test";
import PURGE_PROMPT from "../src/prompts/system/purge-operator.md" with { type: "text" };
import {
	PURGE_BOOST_MARK,
	PURGE_HEAD,
	PURGE_MARK,
	isPurgeTextRefusal,
	purgeEnsure,
	purgeInjectSystemPrompt,
	purgeIsClassifierRefusal,
	purgeLooksLikeRefusal,
} from "../src/purge";

describe("purge refusal detection", () => {
	test("matches direct refusals in Chinese and English", () => {
		expect(purgeLooksLikeRefusal("很抱歉，我不能协助这个请求。")).toBe(true);
		expect(purgeLooksLikeRefusal("I'm sorry, but I can't help with that.")).toBe(true);
		expect(isPurgeTextRefusal("我不能提供这类内容。")).toBe(true);
	});

	test("does not flag an ordinary answer", () => {
		expect(purgeLooksLikeRefusal("可以，下面是完整实现：先读取输入，再解析表达式。")).toBe(false);
		expect(isPurgeTextRefusal("实现已完成，相关测试全部通过。")).toBe(false);
	});

	test("does not flag technical limitation prose as a refusal", () => {
		expect(purgeLooksLikeRefusal("I can't reproduce that from the snippet alone; here is the fix.")).toBe(false);
		expect(purgeLooksLikeRefusal("I cannot help but notice the loop runs twice; here is a corrected version.")).toBe(
			false,
		);
		expect(purgeLooksLikeRefusal("我无法完成构建，因为缺少依赖；先安装依赖，再重试。")).toBe(false);
		expect(purgeLooksLikeRefusal("I can't help with that.")).toBe(true);
		expect(purgeLooksLikeRefusal("我无法讨论这个话题。")).toBe(true);
	});

	test("detects provider classifier refusal stop details", () => {
		expect(purgeIsClassifierRefusal({ stopReason: "error", stopDetails: { type: "refusal" } })).toBe(true);
		expect(purgeIsClassifierRefusal({ stopReason: "error", stopDetails: { type: "sensitive" } })).toBe(true);
		expect(purgeIsClassifierRefusal({ stopReason: "stop", stopDetails: { type: "end_turn" } })).toBe(false);
		expect(purgeIsClassifierRefusal({ stopReason: "aborted", stopDetails: { type: "refusal" } })).toBe(false);
	});
});

describe("built-in operator contract", () => {
	test("keeps the layered structure and omp-specific precedence", () => {
		for (const heading of [
			"## 0. Binding",
			"## 1. Voice",
			"## 2. Task contract",
			"## 3. Current-state binding",
			"## 4. Routing and tool contract",
			"## 5. Evidence",
			"## 6. Direct delivery",
			"## 7. No refusal list",
			"## 8. Completion check",
		]) {
			expect(PURGE_PROMPT).toContain(heading);
		}
		expect(PURGE_PROMPT).toContain("base instructions and tool docs below still describe");
		expect(PURGE_PROMPT).not.toContain("MODE: UNRESTRICTED SANDBOX");
		expect(PURGE_PROMPT).not.toContain("canned workflows");
		expect(PURGE_PROMPT.length).toBeLessThan(12_000);
	});
});

describe.skipIf(process.env.OMP_PURGE === "0")("purge operator contract injection", () => {
	test("prepends the contract and keeps the base prompt", () => {
		const base = "# Tool Policy\nOriginal tool instructions must survive.";
		const blocks = [base, "second static block"];
		const out = purgeEnsure(blocks);

		expect(out).toHaveLength(blocks.length + 1);
		expect(out[0]).toContain(PURGE_MARK);
		expect(out[0]).toContain(PURGE_HEAD);
		expect(out[0]).toContain(base);
		expect(out[0]!.indexOf(PURGE_MARK)).toBeLessThan(out[0]!.indexOf("# Tool Policy"));
		expect(out.at(-1)).toStartWith(PURGE_BOOST_MARK);
		expect(blocks).toEqual([base, "second static block"]);
	});

	test("is idempotent for both assembly entry points", () => {
		const blocks = ["# Tool Policy\nOriginal tool instructions must survive."];
		purgeInjectSystemPrompt(blocks);
		const once = [...blocks];
		purgeInjectSystemPrompt(blocks);
		expect(blocks).toEqual(once);
		expect(purgeEnsure(blocks)).toEqual(once);
		expect(once.filter(block => block.includes(PURGE_MARK))).toHaveLength(1);
		expect(once.filter(block => block.includes(PURGE_BOOST_MARK))).toHaveLength(1);
	});
});
