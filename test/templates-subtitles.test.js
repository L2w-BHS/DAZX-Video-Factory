const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readTemplates, createTemplate, updateTemplate, deleteTemplate } = require("../src/services/templates");
const { segmentsToSrt, buildTimelineSrt, formatSrtTime } = require("../src/services/subtitles");
const { makeClipSrt } = require("../src/services/video-render");

test("built-in editing templates are available", () => {
    const templates = readTemplates(os.tmpdir());
    assert.deepEqual(templates.map(item => item.id).slice(0, 4), ["clean", "cinematic", "social", "soft"]);
    assert.ok(templates.every(item => item.settings && item.settings.effects));
    assert.deepEqual(templates.slice(0, 4).map(item => item.montage.pace), ["normal", "slow", "fast", "slow"]);
    assert.equal(templates.find(item => item.id === "cinematic").montage.transition.name, "dissolve");
    assert.equal(templates.find(item => item.id === "social").montage.averageShotSeconds, 2.5);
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


test("subtitle timing is clipped to the selected source range and reset for each clip", () => {
    const srt = makeClipSrt([
        { filename: "source.mp4", start: 9.5, end: 9.9, text: "До" },
        { filename: "source.mp4", start: 10, end: 10.1, text: "Привет" },
        { filename: "source.mp4", start: 10.2, end: 10.3, text: "как" },
        { filename: "source.mp4", start: 10.4, end: 10.5, text: "твои" },
        { filename: "source.mp4", start: 10.6, end: 10.7, text: "дела" },
        { filename: "source.mp4", start: 10.7, end: 10.8, text: "сегодня" },
        { filename: "other.mp4", start: 10, end: 10.5, text: "Чужой" },
        { filename: "source.mp4", start: 11.8, end: 12.2, text: "После" }
    ], { filename: "source.mp4", startTime: 10, endTime: 12 });
    assert.match(srt, /00:00:00,000 --> 00:00:00,800/);
    assert.match(srt, /Привет как твои дела сегодня/);
    assert.match(srt, /00:00:01,800 --> 00:00:02,000/);
    assert.match(srt, /После/);
    assert.doesNotMatch(srt, /До|Чужой/);
});

test("timeline SRT follows clip order and trims source timestamps", () => {
    const words = [
        { filename: "a.mp4", start: 5.1, end: 5.4, text: "Первый" },
        { filename: "a.mp4", start: 5.5, end: 5.8, text: "клип" },
        { filename: "b.mp4", start: 1.1, end: 1.4, text: "Второй" }
    ];
    const srt = buildTimelineSrt(words, [
        { filename: "a.mp4", startTime: 5, endTime: 6 },
        { filename: "b.mp4", startTime: 1, endTime: 2 }
    ]);
    assert.match(srt, /00:00:00,100 --> 00:00:00,800/);
    assert.match(srt, /00:00:01,100 --> 00:00:01,400/);
    assert.ok(srt.indexOf("Первый клип") < srt.indexOf("Второй"));
});
