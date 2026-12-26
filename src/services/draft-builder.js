const fs = require("fs");
const path = require("path");

const TARGET_SECONDS = 90;
const MAX_SECONDS = 120;
const SHOT_SECONDS = 6;

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function scoreScene(scene) {
    const duration = Number(scene.endTime) - Number(scene.startTime);
    if (!Number.isFinite(duration) || duration < 1.2) return -1;

    // Без распознавания содержимого оцениваем только пригодность отрезка по длине.
    if (duration >= 2.5 && duration <= 8) return 100 - Math.abs(duration - 5) * 4;
    if (duration < 2.5) return 55 + duration * 8;
    return Math.max(20, 80 - (duration - 8) * 5);
}

function buildDraft(projectPath, projectId) {
    const analysisDir = path.join(projectPath, "analysis");
    const scenesPath = path.join(analysisDir, "ai-scenes.json");
    if (!fs.existsSync(scenesPath)) {
        const error = new Error("Сначала выполните поиск смен сцен.");
        error.statusCode = 400;
        throw error;
    }

    const source = JSON.parse(fs.readFileSync(scenesPath, "utf8"));
    const mediaAnalysisPath = path.join(analysisDir, "analysis.json");
    const mediaAnalysis = fs.existsSync(mediaAnalysisPath)
        ? JSON.parse(fs.readFileSync(mediaAnalysisPath, "utf8"))
        : { files: [] };
    const framesByFile = new Map((mediaAnalysis.files || []).map(item => [item.filename, item.frames || []]));
    const indexPath = path.join(projectPath, "files-index.json");
    let fileIndex = {};
    if (fs.existsSync(indexPath)) {
        try { fileIndex = JSON.parse(fs.readFileSync(indexPath, "utf8")); } catch (_) {}
    }
    const candidates = [];

    for (const video of source.videos || []) {
        if (video.error) continue;
        for (const scene of video.scenes || []) {
            const score = scoreScene(scene);
            if (score < 0) continue;

            const sourceStart = Number(scene.startTime);
            const sourceEnd = Number(scene.endTime);
            const sourceDuration = sourceEnd - sourceStart;
            // Длинную сцену разбиваем на короткие самостоятельные планы.
            for (let offset = sourceStart; offset < sourceEnd; offset += SHOT_SECONDS) {
                const duration = Math.min(SHOT_SECONDS, sourceEnd - offset);
                if (duration < 1.2) continue;
                const startTime = clamp(offset, sourceStart, sourceEnd - duration);
                const midpoint = startTime + duration / 2;
                const frames = framesByFile.get(video.filename) || [];
                const nearest = frames.reduce((best, frame) =>
                    !best || Math.abs(Number(frame.time) - midpoint) < Math.abs(Number(best.time) - midpoint)
                        ? frame : best, null);
                candidates.push({
                    filename: video.filename,
                    displayName: fileIndex[video.filename] || video.filename,
                    startTime: Number(startTime.toFixed(2)),
                    endTime: Number((startTime + duration).toFixed(2)),
                    duration: Number(duration.toFixed(2)),
                    score: Number(scoreScene({ startTime: 0, endTime: duration }).toFixed(1)),
                    previewUrl: nearest ? nearest.url : scene.previewUrl || null
                });
            }
        }
    }

    // Фотографии превращаются в короткие неподвижные планы по 4 секунды.
    for (const imageFile of mediaAnalysis.files || []) {
        if (imageFile.type !== "image" || imageFile.status !== "ready") continue;
        candidates.push({
            filename: imageFile.filename,
            displayName: fileIndex[imageFile.filename] || imageFile.filename,
            startTime: 0,
            endTime: 4,
            duration: 4,
            score: 90,
            previewUrl: "/api/projects/" + projectId + "/files/" + encodeURIComponent(imageFile.filename),
            isImage: true
        });
    }

    if (!candidates.length) {
        const error = new Error("Не нашлось подходящих фрагментов. Проверьте, что видео проанализировано.");
        error.statusCode = 400;
        throw error;
    }

    // Сначала берём наиболее подходящие по длительности фрагменты.
    candidates.sort((a, b) => b.score - a.score || a.filename.localeCompare(b.filename) || a.startTime - b.startTime);
    const selected = [];
    let total = 0;

    for (const item of candidates) {
        if (selected.length >= 30 || total + item.duration > MAX_SECONDS) continue;
        selected.push(item);
        total += item.duration;
        if (total >= TARGET_SECONDS) break;
    }

    // Возвращаем выбранные отрезки в естественный порядок исходников.
    selected.sort((a, b) => a.filename.localeCompare(b.filename) || a.startTime - b.startTime);

    const timeline = selected.map((item, index) => ({
        ...item,
        order: index + 1
    }));

    const draft = {
        projectId,
        createdAt: new Date().toISOString(),
        status: "draft",
        mode: "local",
        targetDuration: TARGET_SECONDS,
        totalDuration: Number(total.toFixed(2)),
        clips: timeline,
        notes: [
            "Это предварительный план, а не готовый видеофайл.",
            "Сцены отобраны по длительности: содержимое кадров пока не распознаётся.",
            "Перед монтажом можно изменить порядок и исключить неподходящие фрагменты."
        ]
    };

    const outputDir = path.join(projectPath, "analysis");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "draft.json"), JSON.stringify(draft, null, 2), "utf8");
    return draft;
}

module.exports = { buildDraft };
