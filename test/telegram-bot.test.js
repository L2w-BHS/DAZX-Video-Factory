const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    parseAllowedChatIds,
    isValidProjectId,
    readReview,
    writeReview,
    createReviewKeyboard,
    formatBytes,
    createTelegramBot
} = require("../src/services/telegram-bot");

test("Telegram access list parses comma-separated chat IDs", () => {
    assert.deepEqual([...parseAllowedChatIds("123, -456, ,789")], ["123", "-456", "789"]);
});

test("Telegram bot accepts only UUID-shaped project IDs", () => {
    assert.equal(isValidProjectId("123e4567-e89b-12d3-a456-426614174000"), true);
    assert.equal(isValidProjectId("../../project"), false);
    assert.equal(isValidProjectId(""), false);
});

test("review state is stored and restored from the project analysis folder", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-telegram-"));
    try {
        const review = {
            status: "revision_requested",
            updatedAt: "2026-12-27T00:00:00.000Z",
            revisionNote: "Сделать начало динамичнее",
            history: [{ action: "revision_requested", note: "Сделать начало динамичнее" }]
        };
        writeReview(root, review);
        assert.deepEqual(readReview(root), review);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("review keyboard contains approve, revise and reject actions", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const keyboard = createReviewKeyboard(id);
    const callbacks = keyboard.inline_keyboard.flat().map(button => button.callback_data);
    assert.deepEqual(callbacks, [
        "review:approve:" + id,
        "review:revise:" + id,
        "review:reject:" + id
    ]);
});

test("file sizes are formatted for Telegram captions", () => {
    assert.equal(formatBytes(1024 * 1024), "1.0 МБ");
    assert.equal(formatBytes(1024 * 1024 * 1024), "1.00 ГБ");
});

test("Telegram bot stays disabled when no token is configured", () => {
    const bot = createTelegramBot({ token: "", projectsDir: os.tmpdir() });
    assert.equal(bot.configured, false);
    assert.equal(typeof bot.stop, "function");
});

const {
    createMainKeyboard,
    progressBar,
    statusLabel
} = require("../src/services/telegram-bot");

test("dashboard keyboard has useful sections and no internal product branding", () => {
    const keyboard = createMainKeyboard();
    const buttons = keyboard.inline_keyboard.flat();
    const labels = buttons.map(button => button.text).join(" ");
    assert.match(labels, /Создать ролик/);
    assert.match(labels, /Проекты/);
    assert.match(labels, /Стили/);
    assert.match(labels, /Материалы/);
    assert.doesNotMatch(labels, /dazx/i);
    assert.ok(buttons.every(button => button.callback_data.length <= 64));
});

test("animated progress bar is clamped and has a stable width", () => {
    assert.equal(progressBar(0), "░".repeat(12));
    assert.equal(progressBar(100), "▓".repeat(12));
    assert.equal(progressBar(150), "▓".repeat(12));
    assert.equal(progressBar(-10), "░".repeat(12));
});

test("project status labels are clear for the dashboard", () => {
    assert.equal(statusLabel({ status: "created" }, "pending"), "Создан");
    assert.equal(statusLabel({ status: "rendered" }, "pending"), "Готов к проверке");
    assert.equal(statusLabel({ status: "rejected" }, "rejected"), "Отклонён");
});
