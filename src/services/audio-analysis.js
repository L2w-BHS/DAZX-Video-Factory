const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".mpeg", ".mpg"]);

async function hasAudio(filePath) {
    try {
        const result = await execFileAsync("ffprobe", [
            "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index,codec_name,sample_rate,channels,channel_layout", "-of", "json", filePath
        ], { maxBuffer: 1024 * 1024 });
        const parsed = JSON.parse(result.stdout || "{}");
        return parsed.streams && parsed.streams[0] || null;
    } catch (_) {
        return null;
    }
}

async function analyzeAudioFile(filePath, filename) {
    const stream = await hasAudio(filePath);
    if (!stream) return { filename, hasAudio: false, status: "no_audio" };
    const args = [
        "-hide_banner", "-nostats", "-i", filePath,
        "-vn", "-af", "silencedetect=noise=-35dB:d=0.6,volumedetect",
        "-f", "null", "-"
    ];
    let output = "";
    try {
        const result = await execFileAsync("ffmpeg", args, { maxBuffer: 2 * 1024 * 1024 });
        output = String(result.stderr || "");
    } catch (error) {
        output = String(error.stderr || error.message || "");
    }
    // FFmpeg writes analysis filter output to stderr on both success and failure.
    const silence = [];
    const pattern = /silence_start:\s*([\d.]+)|silence_end:\s*([\d.]+)/g;
    let match;
    let openSilence = null;
    while ((match = pattern.exec(output))) {
        if (match[1] !== undefined) openSilence = Number(match[1]);
        else if (match[2] !== undefined && openSilence !== null) {
            silence.push({ start: openSilence, end: Number(match[2]), duration: Number((Number(match[2]) - openSilence).toFixed(2)) });
            openSilence = null;
        }
    }
    const mean = output.match(/mean_volume:\s*(-?[\d.]+)\s*dB/i);
    const peak = output.match(/max_volume:\s*(-?[\d.]+)\s*dB/i);
    const duration = output.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
    const durationSeconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null;
    if (openSilence !== null && Number.isFinite(durationSeconds) && durationSeconds > openSilence) {
        silence.push({ start: openSilence, end: durationSeconds, duration: Number((durationSeconds - openSilence).toFixed(2)) });
    }
    return {
        filename,
        hasAudio: true,
        status: "analyzed",
        codec: stream.codec_name || null,
        sampleRate: Number(stream.sample_rate) || null,
        channels: Number(stream.channels) || null,
        channelLayout: stream.channel_layout || null,
        duration: durationSeconds,
        meanVolumeDb: mean ? Number(mean[1]) : null,
        peakVolumeDb: peak ? Number(peak[1]) : null,
        silenceSegments: silence.slice(0, 300),
        silenceCount: silence.length,
        longSilences: silence.filter(item => item.duration >= 1.2).length
    };
}

async function analyzeAudioProject(projectPath, projectId, onProgress = () => {}) {
    const filesDir = path.join(projectPath, "files");
    // Analyze every audio/video source, including music tracks that are not part of the visual timeline.
    const files = fs.readdirSync(filesDir, { withFileTypes: true })
        .filter(item => item.isFile() && AUDIO_EXTENSIONS.has(path.extname(item.name).toLowerCase()));
    const results = [];
    for (let index = 0; index < files.length; index += 1) {
        const entry = files[index];
        onProgress({ progress: Math.round((index / Math.max(1, files.length)) * 100), message: "Слушаю и проверяю звук: " + entry.name });
        try {
            results.push(await analyzeAudioFile(path.join(filesDir, entry.name), entry.name));
        } catch (error) {
            results.push({ filename: entry.name, status: "error", error: String(error.message || error).slice(0, 300) });
        }
    }
    const analyzed = results.filter(item => item.status === "analyzed");
    const report = {
        projectId,
        provider: "FFmpeg",
        createdAt: new Date().toISOString(),
        summary: {
            files: files.length,
            audioTracks: analyzed.length,
            silentTracks: results.filter(item => item.status === "no_audio").length,
            tracksWithLongSilence: analyzed.filter(item => item.longSilences > 0).length,
            totalSilenceSegments: analyzed.reduce((sum, item) => sum + item.silenceCount, 0)
        },
        files: results
    };
    const analysisDir = path.join(projectPath, "analysis");
    fs.mkdirSync(analysisDir, { recursive: true });
    fs.writeFileSync(path.join(analysisDir, "audio-analysis.json"), JSON.stringify(report, null, 2), "utf8");
    return report;
}

function readAudioAnalysis(projectPath) {
    try { return JSON.parse(fs.readFileSync(path.join(projectPath, "analysis", "audio-analysis.json"), "utf8")); }
    catch (_) { return null; }
}

module.exports = { analyzeAudioProject, readAudioAnalysis, analyzeAudioFile };
