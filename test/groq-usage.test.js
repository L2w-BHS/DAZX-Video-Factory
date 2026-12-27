const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { recordGroqResponse, getGroqUsage } = require("../src/services/groq-usage");

test("Groq usage snapshot records daily requests and minute token headers", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "groq-usage-"));
    try {
        const headers = new Map([
            ["x-ratelimit-remaining-requests", "91"],
            ["x-ratelimit-limit-requests", "100"],
            ["x-ratelimit-reset-requests", "3h"],
            ["x-ratelimit-remaining-tokens", "740"],
            ["x-ratelimit-limit-tokens", "1000"],
            ["x-ratelimit-reset-tokens", "8s"]
        ]);
        recordGroqResponse(root, { headers: { get: key => headers.get(key) || null } }, "test-model", { total_tokens: 123 });
        const usage = getGroqUsage(root);
        assert.equal(usage.available, true);
        assert.equal(usage.requestsRemainingToday, 91);
        assert.equal(usage.requestsLimitToday, 100);
        assert.equal(usage.tokensRemainingThisMinute, 740);
        assert.equal(usage.daily.tokensObserved, 123);
        assert.equal(usage.dailyTokenQuotaAvailable, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});


test("missing Groq usage snapshot explains that a real API response is needed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "groq-usage-empty-"));
    try {
        const usage = getGroqUsage(root);
        assert.equal(usage.available, false);
        assert.match(usage.message, /реальный запрос к модели/i);
        assert.match(usage.message, /не расходовать лимит/i);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
