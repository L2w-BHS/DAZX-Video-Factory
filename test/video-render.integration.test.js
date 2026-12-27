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
    const imagePath = path.join(filesDir, "still.png");
    const musicPath = path.join(filesDir, "music.wav");
    execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-t", "8", "-y", musicPath
    ]);
    execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=red:s=320x240:d=1",
        "-frames:v", "1", "-y", imagePath
    ]);
    execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100",
        "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-y", sourcePath
    ]);

    fs.writeFileSync(path.join(analysisDir, "draft.json"), JSON.stringify({
        musicFilename: "music.wav",
        clips: [
            { filename: "sample.mp4", startTime: 1, endTime: 3, duration: 2, transitionAfter: { name: "dissolve", duration: 0.5 } },
            { filename: "still.png", startTime: 0, endTime: 2, duration: 2, isImage: true },
            { filename: "sample.mp4", startTime: 4, endTime: 6, duration: 2 }
        ]
    }));

    try {
        const updates = [];
        const result = await renderProject(root, "project-id", update => updates.push(update));
        const outputPath = path.join(root, "renders", result.filename);
        assert.equal(result.status, "completed");
        assert.ok(fs.existsSync(outputPath));
        assert.ok(fs.statSync(outputPath).size > 1000);
        assert.equal(result.duration, 5.5);
        assert.ok(updates.some(update => update.progress >= 80));
        const probe = JSON.parse(execFileSync("ffprobe", [
            "-v", "error", "-show_entries", "format=duration",
            "-of", "json", outputPath
        ], { encoding: "utf8" }));
        assert.ok(Number(probe.format.duration) >= 5.0);
        assert.ok(Number(probe.format.duration) <= 6.0);
        const audioProbe = JSON.parse(execFileSync("ffprobe", [
            "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name",
            "-of", "json", outputPath
        ], { encoding: "utf8" }));
        assert.equal(audioProbe.streams[0].codec_name, "aac");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
