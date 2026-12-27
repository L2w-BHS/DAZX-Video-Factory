const fs = require("fs");
const path = require("path");

const TARGET_SECONDS = 90;
const MAX_SECONDS = 120;
const SHOT_SECONDS = 6;
const MAX_CLIPS = 30;

function scoreScene(scene) {
    if (scene.keep === false) return -1;
    const duration = Number(scene.endTime) - Number(scene.startTime);
    if (!Number.isFinite(duration) || duration < 1.2) return -1;

    const durationScore = duration <= 8
        ? 100 - Math.abs(duration - 5) * 4
        : Math.max(20, 80 - (duration - 8) * 5);
    const qualityAdjustment = scene.visualQuality === "good" ? 12
        : scene.visualQuality === "poor" ? -35 : 0;
    return durationScore + qualityAdjustment;
}

function addToGroup(groups, filename, clip) {
    if (!groups.has(filename)) groups.set(filename, []);
    groups.get(filename).push(clip);
}

function selectBalanced(groups) {
    const queues = [...groups.values()].map(items =>
        items.sort((a, b) => b.score - a.score || a.startTime - b.startTime)
    );
    const positions = queues.map(() => 0);
    const selected = [];
    let total = 0;

    // Берём фрагменты по очереди из разных исходников, чтобы один длинный файл
    // не занял весь ролик, если пользователь добавил несколько материалов.
    while (selected.length < MAX_CLIPS && total < TARGET_SECONDS) {
        let addedInRound = false;

        for (let index = 0; index < queues.length; index += 1) {
            const queue = queues[index];
            while (
                positions[index] < queue.length &&
                total + queue[positions[index]].duration > MAX_SECONDS
            ) {
                positions[index] += 1;
            }

            if (positions[index] >= queue.length) continue;
            const clip = queue[positions[index]];
            positions[index] += 1;
            selected.push(clip);
            total += clip.duration;
            addedInRound = true;

            if (total >= TARGET_SECONDS || selected.length >= MAX_CLIPS) break;
        }

        if (!addedInRound) break;
    }

    return selected;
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
    const framesByFile = new Map((mediaAnalysis.files || []).map(item => [
        item.filename,
        item.frames || []
    ]));

    const indexPath = path.join(projectPath, "files-index.json");
    let fileIndex = {};
    if (fs.existsSync(indexPath)) {
        try {
            fileIndex = JSON.parse(fs.readFileSync(indexPath, "utf8"));
        } catch (_) {
            fileIndex = {};
        }
    }

    const groups = new Map();
    let shotSeconds = SHOT_SECONDS;
    let projectStyle = null;
    let defaultMusicFilename = null;
    try {
        const project = JSON.parse(fs.readFileSync(path.join(projectPath, "project.json"), "utf8"));
        projectStyle = project.styleProfile || null;
        defaultMusicFilename = project.defaultMusicFilename || null;
        const suggested = Number(projectStyle?.analysis?.averageShotSeconds);
        if (Number.isFinite(suggested) && suggested >= 1.5 && suggested <= 20) {
            shotSeconds = suggested;
        }
    } catch (_) {}

    for (const video of source.videos || []) {
        if (video.error) continue;

        for (const scene of video.scenes || []) {
            const sceneScore = scoreScene(scene);
            if (sceneScore < 0) continue;

            const sourceStart = Number(scene.startTime);
            const sourceEnd = Number(scene.endTime);
            if (!Number.isFinite(sourceStart) || !Number.isFinite(sourceEnd) || sourceEnd <= sourceStart) continue;

            const frames = framesByFile.get(video.filename) || [];
            for (let offset = sourceStart; offset < sourceEnd; offset += shotSeconds) {
                const duration = Math.min(shotSeconds, sourceEnd - offset);
                if (duration < 1.2) continue;

                const startTime = Number(offset.toFixed(2));
                const endTime = Number((offset + duration).toFixed(2));
                const midpoint = (startTime + endTime) / 2;
                const nearest = frames.reduce((best, frame) =>
                    !best || Math.abs(Number(frame.time) - midpoint) < Math.abs(Number(best.time) - midpoint)
                        ? frame
                        : best,
                    null
                );

                addToGroup(groups, video.filename, {
                    filename: video.filename,
                    displayName: fileIndex[video.filename] || video.filename,
                    startTime,
                    endTime,
                    duration: Number(duration.toFixed(2)),
                    score: Number(sceneScore.toFixed(1)),
                    previewUrl: nearest ? nearest.url : scene.previewUrl || null,
                    aiAnalyzed: source.mode === "groq",
                    aiDescription: source.mode === "groq" ? String(scene.description || "") : "",
                    aiAction: source.mode === "groq" ? String(scene.action || "") : "",
                    aiVisualQuality: source.mode === "groq" ? String(scene.visualQuality || "") : "",
                    aiEditingSuggestion: source.mode === "groq" ? String(scene.editingSuggestion || "") : "",
                    aiMood: source.mode === "groq" ? String(scene.mood || "") : ""
                });
            }
        }
    }

    // Фотографии превращаются в короткие неподвижные планы по 4 секунды.
    for (const imageFile of mediaAnalysis.files || []) {
        if (imageFile.type !== "image" || imageFile.status !== "ready") continue;

        addToGroup(groups, imageFile.filename, {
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

    if (![...groups.values()].some(items => items.length)) {
        const error = new Error("Не нашлось подходящих фрагментов. Проверьте, что видео проанализировано.");
        error.statusCode = 400;
        throw error;
    }

    const selected = selectBalanced(groups);
    const total = selected.reduce((sum, item) => sum + item.duration, 0);
    const timeline = selected.map((item, index) => ({
        ...item,
        order: index + 1
    }));
    const defaultTransition = projectStyle?.analysis?.defaultTransition;
    if (defaultTransition && ["fade", "dissolve", "wipeleft", "slideright", "smoothleft", "fadeblack"].includes(defaultTransition.name)) {
        for (let index = 0; index < timeline.length - 1; index += 1) {
            const currentDuration = Number(timeline[index].endTime) - Number(timeline[index].startTime);
            const nextDuration = Number(timeline[index + 1].endTime) - Number(timeline[index + 1].startTime);
            const duration = Math.min(
                Math.max(0.3, Math.min(1.2, Number(defaultTransition.duration) || 0.6)),
                currentDuration - 0.05,
                nextDuration - 0.05
            );
            if (duration >= 0.3) {
                timeline[index].transitionAfter = { name: defaultTransition.name, duration: Number(duration.toFixed(2)) };
            }
        }
    }

    const draft = {
        projectId,
        createdAt: new Date().toISOString(),
        status: "draft",
        mode: source.mode || "local",
        aiProvider: source.mode === "groq" ? "Groq" : null,
        aiModel: source.model || null,
        analyzedFrames: Number(source.analyzedFrames || 0),
        targetDuration: TARGET_SECONDS,
        totalDuration: Number(total.toFixed(2)),
        musicFilename: defaultMusicFilename,
        clips: timeline,
        notes: [
            "Фрагменты распределены между исходными файлами, чтобы в ролике было больше разнообразия.",
            source.mode === "groq"
                ? "Содержание выбранных кадров распознано Groq; границы сцен найдены локально с помощью FFmpeg."
                : "Подбор учитывает длительность сцен и локальные смены изображения.",
            "Перед сборкой можно поменять порядок или убрать неподходящие фрагменты.",
            projectStyle ? "Применён профиль стиля: " + String(projectStyle.name || "Без названия") + ". Целевая длина плана: " + shotSeconds.toFixed(1) + " сек." : "Использованы стандартные настройки темпа."
        ]
    };

    fs.mkdirSync(analysisDir, { recursive: true });
    fs.writeFileSync(path.join(analysisDir, "draft.json"), JSON.stringify(draft, null, 2), "utf8");
    return draft;
}

module.exports = { buildDraft };
