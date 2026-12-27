const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { analyzeAudioFile } = require("../src/services/audio-analysis");

test("audio diagnostics detect silence and measure loudness locally", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "audio-analysis-"));
    const filename = path.join(root, "voice.wav");
    try {
        execFileSync("ffmpeg", [
            "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1.5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1",
            "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]",
            "-map", "[a]", "-y", filename
        ]);
        const report = await analyzeAudioFile(filename, "voice.wav");
        assert.equal(report.status, "analyzed");
        assert.equal(report.hasAudio, true);
        assert.ok(report.meanVolumeDb !== null);
        assert.ok(report.silenceCount >= 1);
        assert.ok(report.longSilences >= 1);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
