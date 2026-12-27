const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { analyzeProjectLocally } = require("./local-scene-analysis");
const { recordGroqResponse, recordGroqError, waitForOutputBudget, waitForInputBudget } = require("./groq-usage");

const DEFAULT_MODEL = "qwen/qwen3.8-27b";
const IMAGES_PER_REQUEST = 1;
const DEFAULT_MAX_FRAMES_PER_VIDEO = 12;
const DEFAULT_SAMPLE_INTERVAL = 2.5;

function fileKey(filename) {
    return crypto.createHash("sha256").update(filename).digest("hex").slice(0, 20);
}

function nearestFrame(frames, time) {
    if (!Array.isArray(frames) || !frames.length) return null;
    return frames.reduce((best, frame) =>
        Math.abs(Number(frame.time) - time) < Math.abs(Number(best.time) - time) ? frame : best
    );
}

function parseModelJson(value) {
    const cleaned = String(value || "").trim()
        .replace(/^\x60{3}(?:json)?\s*/i, "")
        .replace(/\s*\x60{3}$/i, "");
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) {
        throw new Error("Groq вернул ответ в неожиданном формате. Попробуйте ещё раз.");
    }
    return JSON.parse(cleaned.slice(start, end + 1));
}

async function askGroq(model, apiKey, frames, styleInstructions = "", storageDir = null) {
    const content = [{
        type: "text",
        text: [
            "Ты профессиональный видеомонтажёр. Проанализируй кадры из одного исходного видео.",
            styleInstructions ? "Учитывай профиль стиля проекта при оценке кадров и рекомендациях: " + styleInstructions : "",
            "Для каждого кадра верни короткое конкретное описание видимого содержания, действие и рекомендацию для монтажа.",
            "Не выдумывай объекты или события, которых нельзя уверенно увидеть. Если кадр размыт или непонятен, укажи это.",
            "Верни только JSON: { \"frames\": [ { \"index\": 1, \"description\": \"...\", \"action\": \"...\", \"visualQuality\": \"good|normal|poor\", \"keep\": true, \"editingSuggestion\": \"...\", \"mood\": \"...\" } ] }.",
            "Индекс должен совпадать с номером кадра ниже. keep=false ставь только для явно непригодного кадра.",
            "",
            ...frames.map((frame, index) => "Кадр " + (index + 1) + ", время " + frame.time.toFixed(2) + " сек.")
        ].join("\n")
    }];

    for (const frame of frames) {
        const base64 = fs.readFileSync(frame.path).toString("base64");
        content.push({
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64," + base64 }
        });
    }

    await waitForInputBudget(model, 2500);
    await waitForOutputBudget(model, 220);
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + apiKey
        },
        body: JSON.stringify({
            model,
            messages: [{ role: "user", content }],
            temperature: 0.2,
            max_completion_tokens: 220,
            response_format: { type: "json_object" },
            stream: false
        }),
        signal: AbortSignal.timeout(90000)
    });

    const data = await response.json().catch(() => ({}));
    if (storageDir) recordGroqResponse(storageDir, response, model, data.usage);
    if (!response.ok) {
        const message = data.error?.message || "Groq вернул ошибку HTTP " + response.status;
        if (storageDir) recordGroqError(storageDir, message, model);
        const error = new Error(message);
        error.statusCode = response.status === 429 ? 503 : 502;
        throw error;
    }

    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error("Groq не вернул описание кадров. Попробуйте ещё раз.");
    return parseModelJson(text);
}

async function analyzeProjectWithGroq(projectPath, projectId) {
    const apiKey = String(process.env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
        const local = await analyzeProjectLocally(projectPath, projectId);
        return {
            ...local,
            note: "Ключ Groq не настроен. Использован локальный поиск смен сцен без распознавания содержания.",
            provider: "local"
        };
    }

    const model = String(process.env.GROQ_MODEL || DEFAULT_MODEL).trim();
    if (!/^[a-zA-Z0-9._/-]+$/.test(model)) {
        throw new Error("В настройке GROQ_MODEL указано некорректное название модели.");
    }

    // FFmpeg сначала находит границы сцен. В облако уходят только отдельные кадры.
    const result = await analyzeProjectLocally(projectPath, projectId);
    const analysisPath = path.join(projectPath, "analysis", "analysis.json");
    const mediaAnalysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
    const mediaByName = new Map((mediaAnalysis.files || []).map(item => [item.filename, item]));
    let previousResult = null;
    try { previousResult = JSON.parse(fs.readFileSync(path.join(projectPath, "analysis", "ai-scenes.json"), "utf8")); } catch (_) {}
    const previousVideos = new Map((previousResult && previousResult.model === model && Array.isArray(previousResult.videos)
        ? previousResult.videos : []).map(item => [item.filename, item]));
    let analyzedFrames = 0;
    let reusedFrames = 0;
    let styleInstructions = "";
    try {
        const project = JSON.parse(fs.readFileSync(path.join(projectPath, "project.json"), "utf8"));
        const profile = project.styleProfile;
        if (profile) {
            styleInstructions = [
                profile.name,
                profile.description,
                profile.editingRules,
                ...(Array.isArray(profile.feedback) ? profile.feedback.slice(-12).map(item => item.note) : [])
            ].filter(Boolean).join("\n").slice(0, 3500);
        }
    } catch (_) {}

    for (const video of result.videos || []) {
        if (video.error || !Array.isArray(video.scenes) || !video.scenes.length) continue;
        const media = mediaByName.get(video.filename);
        if (!media || !Array.isArray(media.frames)) continue;

        const frameDir = path.join(projectPath, "analysis", fileKey(video.filename));
        const sourcePath = path.join(projectPath, "files", video.filename);
        const sourceStat = fs.statSync(sourcePath);
        const fingerprint = crypto.createHash("sha256")
            .update([sourceStat.size, sourceStat.mtimeMs, model, styleInstructions].join("|"))
            .digest("hex");
        const cachedVideo = previousVideos.get(video.filename);
        if (cachedVideo && cachedVideo.analysisFingerprint === fingerprint &&
            Array.isArray(cachedVideo.scenes) && cachedVideo.scenes.length === video.scenes.length) {
            for (let index = 0; index < video.scenes.length; index += 1) {
                for (const key of ["description", "action", "visualQuality", "keep", "editingSuggestion", "mood", "observations"]) {
                    if (cachedVideo.scenes[index][key] !== undefined) {
                        video.scenes[index][key] = cachedVideo.scenes[index][key];
                    }
                }
            }
            video.analysisFingerprint = fingerprint;
            video.analyzedFrames = Number(cachedVideo.analyzedFrames) || video.scenes.reduce((sum, scene) => sum + (Array.isArray(scene.observations) ? scene.observations.length : 0), 0);
            video.summary = cachedVideo.summary || "Использован сохранённый анализ Groq.";
            video.editingNotes = cachedVideo.editingNotes || [];
            video.recommendedUse = cachedVideo.recommendedUse || "";
            video.mode = "groq";
            reusedFrames += video.analyzedFrames;
            continue;
        }
        video.analysisFingerprint = fingerprint;
        const maxFrames = Math.max(12, Math.min(120, Number(process.env.GROQ_MAX_FRAMES_PER_VIDEO) || DEFAULT_MAX_FRAMES_PER_VIDEO));
        const interval = Math.max(0.25, Math.min(5, Number(process.env.GROQ_FRAME_INTERVAL_SECONDS) || DEFAULT_SAMPLE_INTERVAL));
        const duration = Math.max(0, Number(video.duration) || Math.max(...video.scenes.map(scene => Number(scene.endTime) || 0)));
        const targetTimes = new Set();
        for (let time = 0; time < duration; time += interval) targetTimes.add(Number(time.toFixed(2)));
        // Include scene boundaries and centers so short but important scenes are not skipped.
        for (const scene of video.scenes) {
            const start = Number(scene.startTime) || 0;
            const end = Number(scene.endTime) || start;
            targetTimes.add(Number(((start + end) / 2).toFixed(2)));
            if (end - start > 2.5) {
                targetTimes.add(Number((start + (end - start) * 0.25).toFixed(2)));
                targetTimes.add(Number((start + (end - start) * 0.75).toFixed(2)));
            }
        }
        let times = [...targetTimes].filter(time => time >= 0 && (!duration || time <= duration)).sort((a, b) => a - b);
        if (times.length > maxFrames) {
            times = Array.from({ length: maxFrames }, (_, index) =>
                times[Math.round(index * (times.length - 1) / Math.max(1, maxFrames - 1))]
            );
        }
        let samples = times.map(time => {
            const frame = nearestFrame(media.frames, time);
            if (!frame?.url) return null;
            const filename = path.basename(decodeURIComponent(frame.url.split("/").pop()));
            const framePath = path.join(frameDir, filename);
            if (!fs.existsSync(framePath)) return null;
            const sceneIndex = Math.max(0, video.scenes.findIndex(scene =>
                Number(frame.time) >= Number(scene.startTime) && Number(frame.time) <= Number(scene.endTime)
            ));
            return { sceneIndex, time: Number(frame.time), path: framePath };
        }).filter(Boolean).filter((sample, index, list) =>
            list.findIndex(item => item.path === sample.path) === index
        );

        let videoAnalyzedFrames = 0;
        for (let offset = 0; offset < samples.length; offset += IMAGES_PER_REQUEST) {
            const batch = samples.slice(offset, offset + IMAGES_PER_REQUEST);
            const response = await askGroq(model, apiKey, batch, styleInstructions, path.resolve(projectPath, "..", ".."));
            const descriptions = Array.isArray(response.frames) ? response.frames : [];

            for (const description of descriptions) {
                const localIndex = Number(description.index) - 1;
                if (!Number.isInteger(localIndex) || localIndex < 0 || localIndex >= batch.length) continue;
                const sample = batch[localIndex];
                const scene = video.scenes[sample.sceneIndex];
                const observation = {
                    time: sample.time,
                    description: String(description.description || "").trim().slice(0, 500),
                    action: String(description.action || "").trim().slice(0, 300),
                    editingSuggestion: String(description.editingSuggestion || "").trim().slice(0, 300),
                    visualQuality: ["good", "normal", "poor"].includes(description.visualQuality) ? description.visualQuality : "normal",
                    mood: String(description.mood || "").trim().slice(0, 100)
                };
                scene.observations = Array.isArray(scene.observations) ? scene.observations : [];
                scene.observations.push(observation);
                scene.description = scene.observations.map(item => item.description).filter(Boolean).join(" ").slice(0, 900);
                scene.action = scene.observations.map(item => item.action).filter(Boolean).join("; ").slice(0, 500);
                scene.editingSuggestion = scene.observations.map(item => item.editingSuggestion).filter(Boolean).join("; ").slice(0, 500);
                scene.visualQuality = scene.observations.some(item => item.visualQuality === "poor") ? "poor"
                    : scene.observations.some(item => item.visualQuality === "good") ? "good" : "normal";
                scene.mood = [...new Set(scene.observations.map(item => item.mood).filter(Boolean))].slice(0, 3).join(", ");
                if (description.keep === false) scene.keep = false;
                else if (scene.keep !== false) scene.keep = true;
                videoAnalyzedFrames += 1;
                analyzedFrames += 1;
            }
        }

        video.analyzedFrames = videoAnalyzedFrames;
        const moods = video.scenes.map(scene => scene.mood).filter(Boolean);
        if (moods.length) video.mood = [...new Set(moods)].slice(0, 4).join(", ");
        video.summary = "Groq последовательно изучил " + videoAnalyzedFrames + " кадров с временными метками; описания объединены по " + video.scenes.length + " сценам.";
        video.editingNotes = [
            "Содержание выбранных кадров распознано облачной моделью Groq.",
            "Границы сцен предварительно найдены локально с помощью FFmpeg.",
            "Перед сборкой проверьте выбранные фрагменты."
        ];
        video.recommendedUse = "Используйте описания сцен и рекомендации как подсказки при выборе фрагментов.";
        video.mode = "groq";
    }

    result.mode = "groq";
    result.provider = "Groq";
    result.model = model;
    result.newlyAnalyzedFrames = analyzedFrames;
    result.analyzedFrames = analyzedFrames + reusedFrames;
    result.reusedFrames = reusedFrames;
    result.note = "В Groq отправлены выборочные кадры с адаптивным шагом около " + (Number(process.env.GROQ_FRAME_INTERVAL_SECONDS) || DEFAULT_SAMPLE_INTERVAL) + " сек. (лимит " + (Number(process.env.GROQ_MAX_FRAMES_PER_VIDEO) || DEFAULT_MAX_FRAMES_PER_VIDEO) + " кадров на видео). Повторно использовано из кэша: " + reusedFrames + " кадров. Исходные видео целиком не загружались.";
    fs.writeFileSync(
        path.join(projectPath, "analysis", "ai-scenes.json"),
        JSON.stringify(result, null, 2),
        "utf8"
    );
    return result;
}

module.exports = { analyzeProjectWithGroq };
