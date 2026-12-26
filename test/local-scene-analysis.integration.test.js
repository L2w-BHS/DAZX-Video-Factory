const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { analyzeProjectLocally } = require("../src/services/local-scene-analysis");

test("local scene analysis detects a hard visual cut without an AI key", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "local scene analysis-"));
    const filesDir = path.join(root, "files");
    const analysisDir = path.join(root, "analysis");
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(analysisDir, { recursive: true });
    const sourcePath = path.join(filesDir, "two-scenes.mp4");

    execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=red:s=320x240:r=25:d=2",
        "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=25:d=2",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
        "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", sourcePath
    ]);

    fs.writeFileSync(path.join(analysisDir, "analysis.json"), JSON.stringify({
        files: [{
            filename: "two-scenes.mp4",
            type: "video",
            status: "ready",
            duration: 4,
            frames: [
                { time: 1, url: "/frame-one.jpg" },
                { time: 3, url: "/frame-two.jpg" }
            ]
        }]
    }));

    try {
        const result = await analyzeProjectLocally(root, "project-id");
        assert.equal(result.mode, "local");
        assert.equal(result.videos.length, 1);
        assert.ok(result.videos[0].detectedCuts >= 1);
        assert.ok(result.videos[0].scenes.length >= 2);
        assert.ok(fs.existsSync(path.join(analysisDir, "ai-scenes.json")));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
