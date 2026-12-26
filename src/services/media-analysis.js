const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const crypto = require("crypto");
const execFileAsync = promisify(execFile);

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".mpeg", ".mpg"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus"]);
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff", ".avif"]);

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

async function createVideoFrames(filePath, outputDir) {
    // Извлекаем ровно 3 кадра в секунду: 0.000, 0.333, 0.667, 1.000 и т.д.
    // Один запуск FFmpeg эффективнее, чем отдельный процесс для каждого кадра.
    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });

    await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-i", filePath,
        "-vf", "fps=3,scale=640:-2",
        "-q:v", "4",
        "-y",
        path.join(outputDir, "frame-%06d.jpg")
    ], { maxBuffer: 10 * 1024 * 1024 });

    return fs.readdirSync(outputDir)
        .filter(name => /^frame-\d{6}\.jpg$/i.test(name))
        .sort()
        .map(filename => ({
            filename,
            // Нумерация начинается с кадра 1, который соответствует времени 0 секунд.
            time: (Number(filename.match(/\d+/)[0]) - 1) / 3
        }));
}

async function analyzeProject(projectPath, projectId) {
    const filesDir = path.join(projectPath, "files");
    const analysisDir = path.join(projectPath, "analysis");
    fs.mkdirSync(analysisDir, { recursive: true });
    let entries = fs.readdirSync(filesDir, { withFileTypes: true }).filter(entry => entry.isFile());
    const selectionPath = path.join(projectPath, "media-selection.json");
    if (fs.existsSync(selectionPath)) {
        try {
            const selected = new Set(JSON.parse(fs.readFileSync(selectionPath, "utf8")));
            entries = entries.filter(entry => selected.has(entry.name));
        } catch (_) {}
    }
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
                const extractedFrames = await createVideoFrames(filePath, frameDir);
                item.frameRate = 3;
                item.frameCount = extractedFrames.length;
                item.frames = extractedFrames.map(frame => ({
                    time: frame.time,
                    url: "/api/projects/" + projectId + "/analysis/frames/" + key + "/" + frame.filename
                }));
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
