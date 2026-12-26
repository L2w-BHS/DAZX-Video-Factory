const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readTemplates, createTemplate, updateTemplate, deleteTemplate } = require("../src/services/templates");
const { segmentsToSrt, formatSrtTime } = require("../src/services/subtitles");

test("built-in editing templates are available", () => {
    const templates = readTemplates(os.tmpdir());
    assert.deepEqual(templates.map(item => item.id).slice(0, 4), ["clean", "cinematic", "social", "soft"]);
    assert.ok(templates.every(item => item.settings && item.settings.effects));
});

test("custom templates can be created, renamed, updated and deleted", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-templates-"));
    try {
        const created = createTemplate(root, { name: "Мой стиль", description: "Тест", settings: { effects: { saturation: 1.4 } } });
        assert.equal(created.name, "Мой стиль");
        assert.equal(readTemplates(root).some(item => item.id === created.id), true);
        const updated = updateTemplate(root, created.id, { name: "Новый стиль", settings: { effects: { contrast: 1.2 } } });
        assert.equal(updated.name, "Новый стиль");
        assert.equal(updated.settings.effects.contrast, 1.2);
        assert.equal(deleteTemplate(root, created.id), true);
        assert.equal(readTemplates(root).some(item => item.id === created.id), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("subtitle words are exported to valid SRT timestamps", () => {
    assert.equal(formatSrtTime(61.234), "00:01:01,234");
    const srt = segmentsToSrt([
        { start: 0.1, end: 0.6, text: "Привет" },
        { start: 0.7, end: 1.2, text: "мир" }
    ]);
    assert.match(srt, /00:00:00,100 --> 00:00:00,600/);
    assert.match(srt, /Привет/);
    assert.match(srt, /мир/);
});
