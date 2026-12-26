const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_FRAMES_PER_VIDEO = Math.min(
    30,
    Math.max(4, Number(process.env.AI_MAX_FRAMES || 24))
);

function fileKey(filename) {
    return crypto.createHash("sha256").update(filename).digest("hex").slice(0, 20);
}

function getOutputText(response) {
    if (typeof response.output_text === "string" && response.output_text.trim()) {
        return response.output_text.trim();
    }

    const chunks = [];
    for (const item of response.output || []) {
        for (const content of item.content || []) {
            if (content.type === "output_text" && content.text) chunks.push(content.text);
        }
    }
    return chunks.join("\n").trim();
}

function parseJson(text) {
    const cleaned = text
        .replace(/^\uFEFF/, "")
        .replace(/^\s*```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/, "");
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) {
        throw new Error("ИИ вернул ответ в неожиданном формате. Попробуйте ещё раз.");
    }
    return JSON.parse(cleaned.slice(start, end + 1));
}

function selectFrames(frames) {
    if (frames.length <= MAX_FRAMES_PER_VIDEO) return frames;
    const selected = [];
    const used = new Set();

    for (let i = 0; i < MAX_FRAMES_PER_VIDEO; i += 1) {
        const index = Math.round(i * (frames.length - 1) / (MAX_FRAMES_PER_VIDEO - 1));
        if (!used.has(index)) {
            used.add(index);
            selected.push(frames[index]);
        }
    }
    return selected;
}

async function requestSceneAnalysis(filename, duration, selectedFrames, frameDir) {
    const content = [{
        type: "input_text",
        text:
            "Проанализируй последовательность кадров из одного исходного видео для последующего монтажа. " +
            "Перед каждым изображением указано точное время кадра в исходном видео. " +
            "Не придумывай события, которых нельзя увидеть. Объединяй соседние кадры в смысловые сцены. " +
            "Выделяй удачные и потенциально интересные моменты, отмечай повторы, пустые или технически слабые фрагменты. " +
            "Верни только JSON без Markdown в формате: " +
            '{"summary":"краткое содержание видео","mood":"атмосфера","scenes":[{"startTime":0,"endTime":5,"description":"что видно","action":"что происходит","visualQuality":"good|normal|weak","keep":true,"editingSuggestion":"как использовать при монтаже"}],"editingNotes":["совет 1"],"recommendedUse":"как лучше использовать это видео"}. ' +
            "Времена startTime и endTime должны быть в секундах исходного видео и опираться на подписи кадров. " +
            "Не создавай сцен за пределами длительности видео. " +
            "Имя файла: " + filename + ". Длительность: " + duration.toFixed(2) + " секунд. " +
            "Всего передано кадров: " + selectedFrames.length + "."
    }];

    for (const frame of selectedFrames) {
        const frameName = path.basename(String(frame.url || "").split("?")[0]);
        const imagePath = path.join(frameDir, frameName);
        if (!fs.existsSync(imagePath)) continue;

        content.push({
            type: "input_text",
            text: "Кадр из исходного видео. Время: " + Number(frame.time || 0).toFixed(2) + " сек."
        });
        content.push({
            type: "input_image",
            image_url: "data:image/jpeg;base64," + fs.readFileSync(imagePath).toString("base64"),
            detail: "low"
        });
    }

    if (content.length === 1) {
        throw new Error("Не удалось найти подготовленные кадры для видео: " + filename);
    }

    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
            "Authorization": "Bearer " + process.env.OPENAI_API_KEY,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            model: process.env.OPENAI_MODEL || "gpt-6.1-terra",
            instructions: "Ты помощник видеомонтажёра. Анализируй только видимое содержимое кадров. Не выдумывай факты. Отвечай на русском языке.",
            input: [{ role: "user", content }],
            text: { format: { type: "json_object" } },
            max_output_tokens: 3000
        })
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = payload.error?.message || "OpenAI API вернул ошибку (" + response.status + ").";
        const error = new Error(message);
        error.statusCode = response.status === 401 ? 401 : response.status === 429 ? 429 : 502;
        throw error;
    }

    const outputText = getOutputText(payload);
    if (!outputText) throw new Error("ИИ не вернул текстовый результат анализа.");
    const result = parseJson(outputText);

    const scenes = Array.isArray(result.scenes) ? result.scenes.map(scene => ({
        startTime: Math.max(0, Math.min(duration, Number(scene.startTime) || 0)),
        endTime: Math.max(0, Math.min(duration, Number(scene.endTime) || 0)),
        description: String(scene.description || "Описание отсутствует").slice(0, 500),
        action: String(scene.action || "").slice(0, 300),
        visualQuality: ["good", "normal", "weak"].includes(scene.visualQuality) ? scene.visualQuality : "normal",
        keep: scene.keep !== false,
        editingSuggestion: String(scene.editingSuggestion || "").slice(0, 500)
    })).map(scene => {
        if (scene.endTime < scene.startTime) scene.endTime = scene.startTime;
        return scene;
    }) : [];

    return {
        filename,
        summary: String(result.summary || "").slice(0, 1200),
        mood: String(result.mood || "").slice(0, 300),
        scenes,
        editingNotes: Array.isArray(result.editingNotes)
            ? result.editingNotes.map(note => String(note).slice(0, 300)).slice(0, 10)
            : [],
        recommendedUse: String(result.recommendedUse || "").slice(0, 600),
        analyzedFrames: content.filter(item => item.type === "input_image").length
    };
}

async function analyzeProjectScenes(projectPath, projectId) {
    if (!process.env.OPENAI_API_KEY) {
        const error = new Error("Не найден OPENAI_API_KEY. Добавьте ключ в файл .env и перезапустите приложение.");
        error.statusCode = 400;
        throw error;
    }

    const analysisPath = path.join(projectPath, "analysis", "analysis.json");
    if (!fs.existsSync(analysisPath)) {
        const error = new Error("Сначала нажмите «Анализировать материалы», чтобы подготовить кадры.");
        error.statusCode = 400;
        throw error;
    }

    const analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
    const videos = (analysis.files || []).filter(item =>
        item.type === "video" && item.status === "ready" && Array.isArray(item.frames) && item.frames.length
    );

    if (!videos.length) {
        const error = new Error("В проекте пока нет видео с подготовленными кадрами.");
        error.statusCode = 400;
        throw error;
    }

    const results = [];
    for (const video of videos) {
        const key = fileKey(video.filename);
        const frameDir = path.join(projectPath, "analysis", key);
        const frames = selectFrames(video.frames);
        try {
            results.push(await requestSceneAnalysis(
                video.filename,
                Number(video.duration || 0),
                frames,
                frameDir
            ));
        } catch (error) {
            if (error.statusCode) throw error;
            results.push({
                filename: video.filename,
                error: error.message || "Не удалось проанализировать видео."
            });
        }
    }

    const result = {
        projectId,
        analyzedAt: new Date().toISOString(),
        model: process.env.OPENAI_MODEL || "gpt-6.1-terra",
        videos: results
    };

    fs.writeFileSync(
        path.join(projectPath, "analysis", "ai-scenes.json"),
        JSON.stringify(result, null, 2),
        "utf8"
    );
    return result;
}

module.exports = { analyzeProjectScenes };
