const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildDraft } = require("../src/services/draft-builder");

function makeProject(t, scenes, files = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-draft-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const analysis = path.join(root, "analysis");
    fs.mkdirSync(analysis, { recursive: true });
    fs.writeFileSync(path.join(analysis, "ai-scenes.json"), JSON.stringify({
        videos: scenes
    }));
    fs.writeFileSync(path.join(analysis, "analysis.json"), JSON.stringify({
        files
    }));
    return root;
}

test("creates a draft no longer than two minutes", t => {
    const projectPath = makeProject(t, [{
        filename: "travel.mp4",
        scenes: [{ startTime: 0, endTime: 118 }]
    }], [{
        filename: "travel.mp4",
        type: "video",
        status: "ready",
        frames: []
    }]);

    const draft = buildDraft(projectPath, "test-project");
    assert.ok(draft.clips.length > 0);
    assert.ok(draft.clips.length <= 30);
    assert.ok(draft.totalDuration <= 120);
    assert.equal(draft.clips[0].order, 1);
    assert.equal(draft.clips.at(-1).order, draft.clips.length);
    assert.equal(
        Number(draft.clips.reduce((sum, clip) => sum + clip.duration, 0).toFixed(2)),
        draft.totalDuration
    );
});

test("supports a project made only of photographs", t => {
    const projectPath = makeProject(t, [], [{
        filename: "photo.jpg",
        type: "image",
        status: "ready"
    }]);

    const draft = buildDraft(projectPath, "test-project");
    assert.equal(draft.clips.length, 1);
    assert.equal(draft.clips[0].isImage, true);
    assert.equal(draft.clips[0].duration, 4);
    assert.equal(draft.totalDuration, 4);
});

test("reports a clear error when no usable scenes or photos exist", t => {
    const projectPath = makeProject(t, [{
        filename: "empty.mp4",
        scenes: [{ startTime: 0, endTime: 0.5 }]
    }], [{
        filename: "empty.mp4",
        type: "video",
        status: "ready"
    }]);

    assert.throws(
        () => buildDraft(projectPath, "test-project"),
        /Не нашлось подходящих фрагментов/
    );
});


test("balances the draft between several source videos", t => {
    const projectPath = makeProject(t, [
        { filename: "first.mp4", scenes: [{ startTime: 0, endTime: 118 }] },
        { filename: "second.mp4", scenes: [{ startTime: 0, endTime: 118 }] }
    ], [
        { filename: "first.mp4", type: "video", status: "ready", frames: [] },
        { filename: "second.mp4", type: "video", status: "ready", frames: [] }
    ]);

    const draft = buildDraft(projectPath, "test-project");
    const firstCount = draft.clips.filter(clip => clip.filename === "first.mp4").length;
    const secondCount = draft.clips.filter(clip => clip.filename === "second.mp4").length;
    assert.ok(firstCount > 0);
    assert.ok(secondCount > 0);
    assert.ok(Math.abs(firstCount - secondCount) <= 1);
    assert.ok(draft.totalDuration <= 120);
});

test("reports a clear error when scene analysis is missing", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-draft-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(
        () => buildDraft(root, "test-project"),
        /Сначала выполните поиск смен сцен/
    );
});


test("does not select scenes the vision model marked as unsuitable", t => {
    const projectPath = makeProject(t, [{
        filename: "moments.mp4",
        scenes: [
            { startTime: 0, endTime: 6, keep: false },
            { startTime: 8, endTime: 14, keep: true }
        ]
    }], [{
        filename: "moments.mp4",
        type: "video",
        status: "ready",
        frames: []
    }]);

    const draft = buildDraft(projectPath, "test-project");
    assert.ok(draft.clips.length > 0);
    assert.ok(draft.clips.every(clip => clip.startTime >= 8));
});


test("preserves vision-model descriptions in draft clips", t => {
    const projectPath = makeProject(t, [{
        filename: "mountains.mp4",
        scenes: [{
            startTime: 0,
            endTime: 6,
            description: "Человек идёт по горной тропе.",
            action: "Поднимается по склону.",
            visualQuality: "good",
            editingSuggestion: "Оставить как выразительный общий план.",
            mood: "Приключение",
            keep: true
        }]
    }], [{
        filename: "mountains.mp4",
        type: "video",
        status: "ready",
        frames: []
    }]);
    const scenesPath = path.join(projectPath, "analysis", "ai-scenes.json");
    const source = JSON.parse(fs.readFileSync(scenesPath, "utf8"));
    source.mode = "groq";
    source.provider = "Groq";
    source.model = "qwen/qwen3.8-27b";
    source.analyzedFrames = 1;
    fs.writeFileSync(scenesPath, JSON.stringify(source));

    const draft = buildDraft(projectPath, "test-project");
    assert.equal(draft.mode, "groq");
    assert.equal(draft.aiProvider, "Groq");
    assert.equal(draft.analyzedFrames, 1);
    assert.equal(draft.clips[0].aiDescription, "Человек идёт по горной тропе.");
    assert.equal(draft.clips[0].aiAction, "Поднимается по склону.");
    assert.equal(draft.clips[0].aiMood, "Приключение");
});

test("applies template pacing and transitions to the draft timeline", t => {
    const projectPath = makeProject(t, [{
        filename: "cinematic.mp4",
        scenes: [{ startTime: 0, endTime: 12 }]
    }], [{
        filename: "cinematic.mp4",
        type: "video",
        status: "ready",
        frames: []
    }]);
    fs.writeFileSync(path.join(projectPath, "project.json"), JSON.stringify({
        styleProfile: {
            name: "Кинематографичный",
            analysis: {
                pace: "slow",
                averageShotSeconds: 6,
                defaultTransition: { name: "dissolve", duration: 0.8 }
            }
        }
    }));
    const draft = buildDraft(projectPath, "test-project");
    assert.equal(draft.clips.length, 2);
    assert.equal(draft.clips[0].duration, 6);
    assert.deepEqual(draft.clips[0].transitionAfter, { name: "dissolve", duration: 0.8 });
    assert.equal(draft.clips[1].transitionAfter, undefined);
});
