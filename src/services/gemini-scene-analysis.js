const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { analyzeProjectLocally } = require("./local-scene-analysis");

const DEFAULT_MODEL = "gemini-3.8-flash";
const FRAMES_PER_REQUEST = 8;

function fileKey(filename) {
    return crypto.createHash("sha256").update(filename).digest("hex").slice(0, 20);
}

function nearestFrame(frames, time) {
    if (!Array.isArray(frames) || !frames.length) return null;
    return frames.reduce((best, frame) =>
        Math.abs(Number(frame.time) - time) < Math.abs(Number(best.time) - time) ? frame : best
    );
}

function parseModelJson(text) {
    const cleaned = String(text || "").trim()
        .replace(/^\x60{3}(?:json)?\s*/i, "")
        .replace(/\s*\x60{3}$/i, "");
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("Gemini вернула ответ в неожиданном формате. Попробуйте ещё раз.");
    return JSON.parse(cleaned.slice(start, end + 1));
}

async function askGemini(model, apiKey, frames) {
    const parts = [{
        text: [
            "Ты профессиональный видеомонтажёр. Проанализируй кадры из одного исходного видео.",
            "Для каждого кадра верни короткое, конкретное описание видимого содержания, действие и рекомендацию для монтажа.",
            "Не выдумывай объекты или события, которых нельзя уверенно увидеть. Если кадр размыт или непонятен, так и укажи.",
            "Верни только JSON такого вида: { \"frames\": [ { \"index\": 1, \"description\": \"...\", \"action\": \"...\", \"visualQuality\": \"good|normal|poor\", \"keep\": true, \"editingSuggestion\": \"...\", \"mood\": \"...\" } ] }.",
            "Индекс должен совпадать с номером кадра ниже. keep=false ставь только если кадр явно не подходит (пустой, закрытый, сильно смазанный или технический).",
            "",
            ...frames.map((frame, index) => "Кадр " + (index + 1) + ", время " + frame.time.toFixed(2) + " сек.")
        ].join("\n")
    }];

    for (const frame of frames) {
        parts.push({
            inline_data: {
                mime_type: "image/jpeg",
                data: fs.readFileSync(frame.path).toString("base64")
            }
        });
    }

    const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey
            },
            body: JSON.stringify({
                contents: [{ role: "user", parts }],
                generationConfig: {
                    temperature: 0.2,
                    responseMimeType: "application/json",
                    maxOutputTokens: 3000
                }
            }),
            signal: AbortSignal.timeout(90000)
        }
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = data.error && data.error.message
            ? data.error.message
            : "Google Gemini вернула ошибку HTTP " + response.status;
        const error = new Error(message);
        error.statusCode = response.status === 429 ? 503 : 502;
        throw error;
    }

    const text = data.candidates?.[0]?.content?.parts
        ?.map(part => part.text || "")
        .join("");
    if (!text) throw new Error("Gemini не вернула описание кадров. Попробуйте ещё раз.");
    return parseModelJson(text);
}

async function analyzeProjectWithGemini(projectPath, projectId) {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
        const local = await analyzeProjectLocally(projectPath, projectId);
        return {
            ...local,
            note: "Ключ Gemini не настроен. Пока использован локальный поиск смен сцен без распознавания содержания.",
            provider: "local"
        };
    }

    const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(model)) {
        throw new Error("В настройке GEMINI_MODEL указано некорректное название модели.");
    }

    // Сначала локально определяем границы сцен. В Gemini отправляются только
    // репрезентативные кадры, а не целые исходные видео.
    const result = await analyzeProjectLocally(projectPath, projectId);
    const analysisPath = path.join(projectPath, "analysis", "analysis.json");
    const mediaAnalysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
    const mediaByName = new Map((mediaAnalysis.files || []).map(item => [item.filename, item]));
    let analyzedFrames = 0;

    for (const video of result.videos || []) {
        if (video.error || !Array.isArray(video.scenes) || !video.scenes.length) continue;
        const media = mediaByName.get(video.filename);
        if (!media || !Array.isArray(media.frames)) continue;

        const key = fileKey(video.filename);
        const frameDir = path.join(projectPath, "analysis", key);
        const samples = video.scenes.map((scene, sceneIndex) => {
            const middle = (Number(scene.startTime) + Number(scene.endTime)) / 2;
            const frame = nearestFrame(media.frames, middle);
            if (!frame || !frame.url) return null;
            const filename = path.basename(decodeURIComponent(frame.url.split("/").pop()));
            const framePath = path.join(frameDir, filename);
            if (!fs.existsSync(framePath)) return null;
            return { sceneIndex, time: Number(frame.time), path: framePath };
        }).filter(Boolean);

        for (let offset = 0; offset < samples.length; offset += FRAMES_PER_REQUEST) {
            const batch = samples.slice(offset, offset + FRAMES_PER_REQUEST);
            const response = await askGemini(model, apiKey, batch);
            const descriptions = Array.isArray(response.frames) ? response.frames : [];

            for (const description of descriptions) {
                const localIndex = Number(description.index) - 1;
                if (!Number.isInteger(localIndex) || localIndex < 0 || localIndex >= batch.length) continue;
                const sample = batch[localIndex];
                const scene = video.scenes[sample.sceneIndex];
                if (typeof description.description === "string" && description.description.trim()) {
                    scene.description = description.description.trim().slice(0, 500);
                }
                if (typeof description.action === "string" && description.action.trim()) {
                    scene.action = description.action.trim().slice(0, 300);
                }
                if (["good", "normal", "poor"].includes(description.visualQuality)) {
                    scene.visualQuality = description.visualQuality;
                }
                if (typeof description.keep === "boolean") scene.keep = description.keep;
                if (typeof description.editingSuggestion === "string" && description.editingSuggestion.trim()) {
                    scene.editingSuggestion = description.editingSuggestion.trim().slice(0, 400);
                }
                if (typeof description.mood === "string" && description.mood.trim()) {
                    scene.mood = description.mood.trim().slice(0, 120);
                }
                analyzedFrames += 1;
            }
        }

        const moods = video.scenes.map(scene => scene.mood).filter(Boolean);
        if (moods.length) video.mood = [...new Set(moods)].slice(0, 4).join(", ");
        video.summary = "Gemini распознала содержание " + analyzedFrames + " кадров. Найдено фрагментов: " + video.scenes.length + ".";
        video.editingNotes = [
            "Содержание кадров распознано облачной моделью Gemini.",
            "Границы сцен предварительно найдены локально с помощью FFmpeg.",
            "Перед сборкой проверьте выбранные фрагменты."
        ];
        video.recommendedUse = "Используйте описания сцен и рекомендации как подсказки при выборе фрагментов.";
        video.mode = "gemini";
    }

    result.mode = "gemini";
    result.provider = "Google Gemini";
    result.model = model;
    result.analyzedFrames = analyzedFrames;
    result.note = "В Gemini отправлены только выбранные кадры. Исходные видео целиком не загружались.";
    fs.writeFileSync(
        path.join(projectPath, "analysis", "ai-scenes.json"),
        JSON.stringify(result, null, 2),
        "utf8"
    );
    return result;
}

module.exports = { analyzeProjectWithGemini };
