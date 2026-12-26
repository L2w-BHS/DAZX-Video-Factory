const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { analyzeProjectLocally } = require("./local-scene-analysis");

const DEFAULT_MODEL = "qwen/qwen3.8-27b";
const IMAGES_PER_REQUEST = 3;
const MAX_FRAMES_PER_VIDEO = 24;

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

async function askGroq(model, apiKey, frames, styleInstructions = "") {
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
            max_completion_tokens: 1800,
            response_format: { type: "json_object" },
            stream: false
        }),
        signal: AbortSignal.timeout(90000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = data.error?.message || "Groq вернул ошибку HTTP " + response.status;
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
    let analyzedFrames = 0;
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
        let samples = video.scenes.map((scene, sceneIndex) => {
            const middle = (Number(scene.startTime) + Number(scene.endTime)) / 2;
            const frame = nearestFrame(media.frames, middle);
            if (!frame?.url) return null;
            const filename = path.basename(decodeURIComponent(frame.url.split("/").pop()));
            const framePath = path.join(frameDir, filename);
            if (!fs.existsSync(framePath)) return null;
            return { sceneIndex, time: Number(frame.time), path: framePath };
        }).filter(Boolean);

        // Не более 24 изображений на исходное видео, равномерно по его сценам.
        if (samples.length > MAX_FRAMES_PER_VIDEO) {
            samples = Array.from({ length: MAX_FRAMES_PER_VIDEO }, (_, index) =>
                samples[Math.round(index * (samples.length - 1) / (MAX_FRAMES_PER_VIDEO - 1))]
            );
        }

        let videoAnalyzedFrames = 0;
        for (let offset = 0; offset < samples.length; offset += IMAGES_PER_REQUEST) {
            const batch = samples.slice(offset, offset + IMAGES_PER_REQUEST);
            const response = await askGroq(model, apiKey, batch, styleInstructions);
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
                videoAnalyzedFrames += 1;
                analyzedFrames += 1;
            }
        }

        const moods = video.scenes.map(scene => scene.mood).filter(Boolean);
        if (moods.length) video.mood = [...new Set(moods)].slice(0, 4).join(", ");
        video.summary = "Groq распознал содержание " + videoAnalyzedFrames + " кадров. Найдено фрагментов: " + video.scenes.length + ".";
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
    result.analyzedFrames = analyzedFrames;
    result.note = "В Groq отправлены только выбранные кадры (до 24 на одно видео). Исходные видео целиком не загружались.";
    fs.writeFileSync(
        path.join(projectPath, "analysis", "ai-scenes.json"),
        JSON.stringify(result, null, 2),
        "utf8"
    );
    return result;
}

module.exports = { analyzeProjectWithGroq };
