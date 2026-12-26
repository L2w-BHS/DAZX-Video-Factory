const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const crypto = require("crypto");
const execFileAsync = promisify(execFile);

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".mpeg", ".mpg"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff"]);

function getMediaType(filename) {
    const extension = path.extname(filename).toLowerCase();
    if (VIDEO_EXTENSIONS.has(extension)) return "video";
    if (AUDIO_EXTENSIONS.has(extension)) return "audio";
    if (IMAGE_EXTENSIONS.has(extension)) return "image";
    return null;
}

function fileKey(filename) {
    return crypto.createHash("sha256").update(filename).digest("hex").slice(0, 20);
}

async function probeFile(filePath) {
    const result = await execFileAsync("ffprobe", [
        "-v", "error", "-show_format", "-show_streams", "-of", "json", filePath
    ], { maxBuffer: 10 * 1024 * 1024 });
    return JSON.parse(result.stdout);
}

async function createVideoFrames(filePath, outputDir, duration) {
    const frames = [];
    const moments = duration > 0 ? [duration * 0.15, duration * 0.5, duration * 0.85] : [0, 1, 2];
    for (let index = 0; index < moments.length; index += 1) {
        const filename = "frame-" + String(index + 1).padStart(2, "0") + ".jpg";
        const outputPath = path.join(outputDir, filename);
        try {
            await execFileAsync("ffmpeg", [
                "-hide_banner", "-loglevel", "error", "-ss", String(Math.max(0, moments[index])),
                "-i", filePath, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", "-y", outputPath
            ], { maxBuffer: 5 * 1024 * 1024 });
            if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) frames.push(filename);
        } catch {
            // Пропускаем кадр, если его не удалось извлечь.
        }
    }
    return frames;
}

async function analyzeProject(projectPath, projectId) {
    const filesDir = path.join(projectPath, "files");
    const analysisDir = path.join(projectPath, "analysis");
    fs.mkdirSync(analysisDir, { recursive: true });
    const entries = fs.readdirSync(filesDir, { withFileTypes: true }).filter(entry => entry.isFile());
    if (entries.length === 0) {
        const error = new Error("Сначала добавьте в проект хотя бы один файл.");
        error.statusCode = 400;
        throw error;
    }
    const results = [];
    for (const entry of entries) {
        const filename = entry.name;
        const filePath = path.join(filesDir, filename);
        const type = getMediaType(filename);
        if (!type) {
            results.push({ filename, type: "unsupported", status: "skipped", message: "Этот формат пока не анализируется." });
            continue;
        }
        try {
            const metadata = await probeFile(filePath);
            const streams = metadata.streams || [];
            const video = streams.find(stream => stream.codec_type === "video");
            const audio = streams.find(stream => stream.codec_type === "audio");
            const duration = Number(metadata.format?.duration || video?.duration || audio?.duration || 0);
            const item = {
                filename, type, status: "ready", size: fs.statSync(filePath).size,
                duration: Number.isFinite(duration) ? duration : 0,
                format: metadata.format?.format_name || "unknown",
                video: video ? {
                    codec: video.codec_name || null, width: video.width || null, height: video.height || null,
                    fps: video.avg_frame_rate && video.avg_frame_rate !== "0/0" ? video.avg_frame_rate : video.r_frame_rate || null
                } : null,
                audio: audio ? { codec: audio.codec_name || null, sampleRate: audio.sample_rate || null, channels: audio.channels || null } : null,
                frames: []
            };
            if (type === "video") {
                const key = fileKey(filename);
                const frameDir = path.join(analysisDir, key);
                fs.mkdirSync(frameDir, { recursive: true });
                const frameNames = await createVideoFrames(filePath, frameDir, item.duration);
                item.frames = frameNames.map(name => "/api/projects/" + projectId + "/analysis/frames/" + key + "/" + name);
            }
            results.push(item);
        } catch (error) {
            results.push({
                filename, type, status: "error",
                message: error.code === "ENOENT" ? "Не найден FFprobe. Установите FFmpeg и добавьте его в PATH." : "Не удалось прочитать файл. Возможно, формат повреждён или не поддерживается."
            });
        }
    }
    const ready = results.filter(item => item.status === "ready");
    const analysis = {
        projectId, analyzedAt: new Date().toISOString(),
        summary: {
            totalFiles: entries.length, analyzedFiles: ready.length,
            videos: ready.filter(item => item.type === "video").length,
            images: ready.filter(item => item.type === "image").length,
            audio: ready.filter(item => item.type === "audio").length,
            totalDuration: ready.reduce((sum, item) => sum + (item.duration || 0), 0)
        },
        files: results
    };
    fs.writeFileSync(path.join(analysisDir, "analysis.json"), JSON.stringify(analysis, null, 2), "utf8");
    return analysis;
}

module.exports = { analyzeProject, getMediaType };
