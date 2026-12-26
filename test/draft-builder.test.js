const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildDraft } = require("../src/services/draft-builder");

function makeProject(sceneData, fileIndex = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-draft-test-"));
    const analysis = path.join(root, "analysis");
    fs.mkdirSync(analysis, { recursive: true });
    fs.writeFileSync(path.join(analysis, "ai-scenes.json"), JSON.stringify(sceneData));
    fs.writeFileSync(path.join(root, "files-index.json"), JSON.stringify(fileIndex));
    return root;
}

test("buildDraft creates a timeline no longer than two minutes", () => {
    const root = makeProject({
        videos: [{
            filename: "source.mp4",
            scenes: [{ startTime: 0, endTime: 100, previewUrl: "/frame.jpg" }]
        }]
    }, { "source.mp4": "Моё видео.mp4" });

    try {
        const draft = buildDraft(root, "project-id");
        assert.ok(draft.clips.length > 0);
        assert.ok(draft.totalDuration <= 120);
        assert.ok(draft.totalDuration >= 80);
        assert.equal(draft.clips[0].displayName, "Моё видео.mp4");
        assert.equal(draft.clips[0].previewUrl, "/frame.jpg");
        assert.equal(draft.status, "draft");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("buildDraft reports a clear error when no scene file exists", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-draft-empty-"));
    try {
        assert.throws(() => buildDraft(root, "project-id"), /Сначала выполните поиск смен сцен/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("buildDraft turns uploaded photos into short video clips", () => {
    const root = makeProject({ videos: [] }, { "cover.jpg": "Обложка.jpg" });
    const analysis = path.join(root, "analysis", "analysis.json");
    fs.writeFileSync(analysis, JSON.stringify({
        files: [{ filename: "cover.jpg", type: "image", status: "ready", frames: [] }]
    }));
    try {
        const draft = buildDraft(root, "project-id");
        assert.equal(draft.clips.length, 1);
        assert.equal(draft.clips[0].isImage, true);
        assert.equal(draft.clips[0].displayName, "Обложка.jpg");
        assert.equal(draft.clips[0].duration, 4);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
