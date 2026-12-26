const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

function fileKey(filename) {
    return crypto.createHash("sha256").update(filename).digest("hex").slice(0, 20);
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

async function detectCuts(filePath) {
    // FFmpeg выбирает кадры, на которых заметно меняется изображение.
    const result = await execFileAsync("ffmpeg", [
        "-hide_banner",
        "-i", filePath,
        "-vf", "select='gt(scene,0.30)',showinfo",
        "-an",
        "-f", "null",
        "-"
    ], { maxBuffer: 20 * 1024 * 1024 }).catch(error => {
        if (error.stderr) return { stderr: error.stderr };
        throw error;
    });

    const stderr = result.stderr || "";
    const times = [];
    const regex = /showinfo.*?pts_time:([0-9]+(?:\.[0-9]+)?)/g;
    let match;
    while ((match = regex.exec(stderr)) !== null) {
        const time = Number(match[1]);
        if (Number.isFinite(time)) times.push(time);
    }
    return [...new Set(times)].sort((a, b) => a - b);
}

function nearestFrame(frames, time) {
    if (!frames.length) return null;
    return frames.reduce((best, frame) =>
        Math.abs(Number(frame.time) - time) < Math.abs(Number(best.time) - time) ? frame : best
    );
}

async function analyzeProjectLocally(projectPath, projectId) {
    const analysisPath = path.join(projectPath, "analysis", "analysis.json");
    if (!fs.existsSync(analysisPath)) {
        const error = new Error("Сначала нажмите «Анализировать материалы», чтобы подготовить кадры.");
        error.statusCode = 400;
        throw error;
    }

    const analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
    const videos = (analysis.files || []).filter(item =>
        item.type === "video" && item.status === "ready" && Number(item.duration) > 0
    );

    const images = (analysis.files || []).filter(item =>
        item.type === "image" && item.status === "ready"
    );
    if (!videos.length && !images.length) {
        const error = new Error("Добавьте хотя бы одно видео или фотографию.");
        error.statusCode = 400;
        throw error;
    }

    const results = [];
    for (const video of videos) {
        const key = fileKey(video.filename);
        const sourcePath = path.join(projectPath, "files", video.filename);
        const frameDir = path.join(projectPath, "analysis", key);
        const duration = Number(video.duration);
        try {
            const cuts = (await detectCuts(sourcePath))
                .filter(time => time > 0.8 && time < duration - 0.8);
            const boundaries = [0, ...cuts, duration];
            const scenes = [];

            for (let i = 0; i < boundaries.length - 1; i += 1) {
                const startTime = boundaries[i];
                const endTime = boundaries[i + 1];
                if (endTime - startTime < 0.5) continue;
                const middle = (startTime + endTime) / 2;
                const frame = nearestFrame(video.frames || [], middle);
                scenes.push({
                    startTime: Number(startTime.toFixed(2)),
                    endTime: Number(endTime.toFixed(2)),
                    description: "Отдельный визуальный фрагмент. Содержание можно посмотреть по кадру.",
                    action: "Смена изображения обнаружена автоматически.",
                    visualQuality: "normal",
                    keep: true,
                    editingSuggestion: "Просмотри фрагмент и реши, подходит ли он для итогового ролика.",
                    previewUrl: frame ? frame.url : null,
                    duration: Number((endTime - startTime).toFixed(2))
                });
            }

            results.push({
                filename: video.filename,
                summary: "Найдено фрагментов: " + scenes.length + ". Анализ выполнен локально, без отправки файлов в интернет.",
                mood: "Не определялась — для этого понадобится визуальная нейросеть.",
                scenes,
                editingNotes: [
                    "Фрагменты разделены по заметным изменениям изображения.",
                    "Автоматическое обнаружение может пропускать плавные переходы или принимать резкое движение камеры за смену сцены.",
                    "Проверь начало и конец каждого фрагмента перед монтажом."
                ],
                recommendedUse: "Используй список как черновую разметку исходного видео.",
                analyzedFrames: 0,
                detectedCuts: cuts.length,
                mode: "local"
            });
        } catch (error) {
            results.push({
                filename: video.filename,
                error: error.message || "Не удалось выполнить локальный анализ."
            });
        }
    }

    const result = {
        projectId,
        analyzedAt: new Date().toISOString(),
        mode: "local",
        model: null,
        videos: results,
        imageCount: images.length,
        note: images.length
            ? "Фотографии будут добавлены в ролик как отдельные кадры."
            : null
    };

    fs.writeFileSync(
        path.join(projectPath, "analysis", "ai-scenes.json"),
        JSON.stringify(result, null, 2),
        "utf8"
    );
    return result;
}

module.exports = { analyzeProjectLocally };
