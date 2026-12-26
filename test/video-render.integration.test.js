const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { renderProject } = require("../src/services/video-render");

test("renderProject creates a playable MP4 from selected clips", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video render integration-"));
    const filesDir = path.join(root, "files");
    const analysisDir = path.join(root, "analysis");
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(analysisDir, { recursive: true });

    const sourcePath = path.join(filesDir, "sample.mp4");
    execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100",
        "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-y", sourcePath
    ]);

    fs.writeFileSync(path.join(analysisDir, "draft.json"), JSON.stringify({
        clips: [
            { filename: "sample.mp4", startTime: 1, endTime: 4, duration: 3 },
            { filename: "sample.mp4", startTime: 4, endTime: 7, duration: 3 }
        ]
    }));

    try {
        const updates = [];
        const result = await renderProject(root, "project-id", update => updates.push(update));
        const outputPath = path.join(root, "renders", result.filename);
        assert.equal(result.status, "completed");
        assert.ok(fs.existsSync(outputPath));
        assert.ok(fs.statSync(outputPath).size > 1000);
        assert.equal(result.duration, 6);
        assert.ok(updates.some(update => update.progress >= 80));
        const probe = JSON.parse(execFileSync("ffprobe", [
            "-v", "error", "-show_entries", "format=duration",
            "-of", "json", outputPath
        ], { encoding: "utf8" }));
        assert.ok(Number(probe.format.duration) >= 5.5);
        assert.ok(Number(probe.format.duration) <= 6.5);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
