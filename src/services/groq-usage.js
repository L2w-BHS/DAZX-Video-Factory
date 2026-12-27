const fs = require("fs");
const path = require("path");

const outputReservations = new Map();
const inputReservations = new Map();

async function waitForInputBudget(model, requestedTokens) {
    const key = String(model || "default");
    const budget = Math.max(2500, Math.min(6500, Number(process.env.GROQ_INPUT_TOKENS_PER_MINUTE) || 6000));
    const tokens = Math.max(1, Math.min(budget, Number(requestedTokens) || 1800));
    while (true) {
        const now = Date.now();
        const active = (inputReservations.get(key) || []).filter(item => now - item.at < 60000);
        const used = active.reduce((sum, item) => sum + item.tokens, 0);
        if (used + tokens <= budget) {
            active.push({ at: now, tokens });
            inputReservations.set(key, active);
            return;
        }
        const oldest = active[0];
        const waitMs = oldest ? Math.max(500, oldest.at + 60000 - now + 250) : 1000;
        await new Promise(resolve => setTimeout(resolve, waitMs));
    }
}

async function waitForOutputBudget(model, requestedTokens) {
    const key = String(model || "default");
    const budget = Math.max(300, Math.min(950, Number(process.env.GROQ_OUTPUT_TOKENS_PER_MINUTE) || 850));
    const tokens = Math.max(1, Math.min(budget, Number(requestedTokens) || 200));
    while (true) {
        const now = Date.now();
        const active = (outputReservations.get(key) || []).filter(item => now - item.at < 60000);
        const used = active.reduce((sum, item) => sum + item.tokens, 0);
        if (used + tokens <= budget) {
            active.push({ at: now, tokens });
            outputReservations.set(key, active);
            return;
        }
        const oldest = active[0];
        const waitMs = oldest ? Math.max(250, oldest.at + 60000 - now + 100) : 1000;
        await new Promise(resolve => setTimeout(resolve, waitMs));
    }
}

function usageFile(storageDir) {
    return path.join(storageDir, "groq-usage.json");
}

function readJson(filename, fallback = {}) {
    try { return JSON.parse(fs.readFileSync(filename, "utf8")); } catch (_) { return fallback; }
}

function recordGroqResponse(storageDir, response, model, usage = null) {
    if (!response || !response.headers) return null;
    const headers = response.headers;
    const get = name => {
        if (typeof headers.get === "function") return headers.get(name);
        return headers[name] || headers[name.toLowerCase()] || null;
    };
    const number = name => {
        const raw = get(name);
        if (raw === null || raw === undefined || String(raw).trim() === "") return null;
        const value = Number(raw);
        return Number.isFinite(value) ? value : null;
    };
    const filename = usageFile(storageDir);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const previous = readJson(filename, {});
    const today = new Date().toISOString().slice(0, 10);
    const daily = previous.date === today ? previous.daily || {} : {};
    const models = previous.date === today ? previous.models || {} : {};
    const tokens = Number(usage && usage.total_tokens);
    const modelName = String(model || "unknown");
    const modelSnapshot = {
        requestsRemainingToday: number("x-ratelimit-remaining-requests") ?? models[modelName]?.requestsRemainingToday ?? null,
        requestsLimitToday: number("x-ratelimit-limit-requests") ?? models[modelName]?.requestsLimitToday ?? null,
        requestsReset: get("x-ratelimit-reset-requests") || models[modelName]?.requestsReset || null,
        tokensRemainingThisMinute: number("x-ratelimit-remaining-tokens") ?? models[modelName]?.tokensRemainingThisMinute ?? null,
        tokensLimitThisMinute: number("x-ratelimit-limit-tokens") ?? models[modelName]?.tokensLimitThisMinute ?? null,
        tokensReset: get("x-ratelimit-reset-tokens") || models[modelName]?.tokensReset || null,
        updatedAt: new Date().toISOString()
    };
    models[modelName] = modelSnapshot;
    const next = {
        date: today,
        models,
        updatedAt: new Date().toISOString(),
        model: modelName,
        ...modelSnapshot,
        // Groq's documented response headers expose daily request quota and minute token quota,
        // but do not expose remaining daily tokens. This is only this application's observed usage.
        daily: {
            requestsObserved: Number(daily.requestsObserved || 0) + 1,
            tokensObserved: Number(daily.tokensObserved || 0) + (Number.isFinite(tokens) ? tokens : 0)
        },
        dailyTokenQuotaAvailable: false
    };
    fs.writeFileSync(filename, JSON.stringify(next, null, 2), "utf8");
    return next;
}

function recordGroqError(storageDir, error, model) {
    const filename = usageFile(storageDir);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const previous = readJson(filename, {});
    const next = {
        ...previous,
        updatedAt: new Date().toISOString(),
        model: String(model || previous.model || "unknown"),
        lastError: String(error && error.message || error || "Unknown error").slice(0, 500)
    };
    fs.writeFileSync(filename, JSON.stringify(next, null, 2), "utf8");
    return next;
}

function getGroqUsage(storageDir) {
    const value = readJson(usageFile(storageDir), null);
    if (!value) return { available: false, message: "Снимок лимитов ещё не сохранён. Groq передаёт остатки в заголовках ответа на реальный запрос к модели. Запустите ИИ-анализ проекта или анализ стиля, затем снова откройте этот раздел. Проверочный запрос специально не отправляем, чтобы не расходовать лимит." };
    return {
        available: true,
        ...value,
        isStale: !value.updatedAt || Date.now() - new Date(value.updatedAt).getTime() > 15 * 60 * 1000
    };
}

module.exports = { recordGroqResponse, recordGroqError, getGroqUsage, waitForOutputBudget, waitForInputBudget };
