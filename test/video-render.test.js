const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { renderProject } = require("../src/services/video-render");

test("renderProject asks for a draft before starting", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-render-empty-"));
    try {
        await assert.rejects(
            renderProject(root, "project-id"),
            /Сначала подготовьте черновик ролика/
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("renderProject rejects an empty draft without calling FFmpeg", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-render-draft-"));
    const analysis = path.join(root, "analysis");
    fs.mkdirSync(analysis, { recursive: true });
    fs.writeFileSync(path.join(analysis, "draft.json"), JSON.stringify({ clips: [] }));
    try {
        await assert.rejects(
            renderProject(root, "project-id"),
            /В черновике нет подходящих фрагментов/
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
