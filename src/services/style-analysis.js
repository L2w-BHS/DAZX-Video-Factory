const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { normalizeSettings, DEFAULT_SETTINGS } = require("./prompt-editor");
const { getClientFolder, getClient } = require("./client-workspaces");
const { recordGroqResponse, recordGroqError, waitForOutputBudget, waitForInputBudget } = require("./groq-usage");

const execFileAsync = promisify(execFile);
const VISUAL_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mpeg", ".mpg", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff", ".avif"]);

function parseJson(value) {
    const text = String(value || "").trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/i, "");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("ИИ вернул ответ в неожиданном формате.");
    return JSON.parse(text.slice(start, end + 1));
}

async function makeFrame(inputPath, outputPath, timestamp = null) {
    const extension = path.extname(inputPath).toLowerCase();
    const isImage = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(extension);
    const args = [];
    if (!isImage && timestamp !== null) args.push("-ss", String(timestamp));
    args.push("-i", inputPath, "-frames:v", "1", "-vf", "scale=1024:-2", "-q:v", "4", "-y", outputPath);
    await execFileAsync("ffmpeg", args, { timeout: 30000, windowsHide: true });
    return outputPath;
}

async function videoDuration(filename) {
    const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filename
    ], { timeout: 15000, windowsHide: true });
    const duration = Number(String(stdout).trim());
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

async function analyzeTrainingStyle(storageDir, workspaceId) {
    const apiKey = String(process.env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
        const error = new Error("Для анализа примеров нужен GROQ_API_KEY. Файлы уже сохранены, добавьте ключ и повторите анализ.");
        error.statusCode = 503;
        throw error;
    }
    const model = String(process.env.GROQ_MODEL || "qwen/qwen3.8-27b").trim();
    const folder = getClientFolder(storageDir, workspaceId, "training");
    const client = getClient(storageDir, workspaceId);
    if (!client) {
        const error = new Error("Рабочее пространство не найдено.");
        error.statusCode = 404;
        throw error;
    }
    const candidates = fs.readdirSync(folder, { withFileTypes: true })
        .filter(item => item.isFile() && VISUAL_EXTENSIONS.has(path.extname(item.name).toLowerCase()))
        .map(item => path.join(folder, item.name));
    if (!candidates.length) {
        const error = new Error("Сначала добавьте готовый ролик и/или скриншоты CapCut в папку Training.");
        error.statusCode = 400;
        throw error;
    }

    const tempDir = path.join(os.tmpdir(), "dazx-style-" + crypto.randomUUID());
    fs.mkdirSync(tempDir, { recursive: true });
    const frames = [];
    const sources = [];
    try {
        for (const filename of candidates.slice(0, 2)) {
            const extension = path.extname(filename).toLowerCase();
            const isVideo = ![".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(extension);
            sources.push(path.basename(filename));
            if (isVideo) {
                const duration = await videoDuration(filename).catch(() => 0);
                if (!duration) continue;
                for (const fraction of [0.2, 0.5, 0.8]) {
                    if (frames.length >= 2) break;
                    const output = path.join(tempDir, crypto.randomUUID() + ".jpg");
                    await makeFrame(filename, output, Math.max(0, Math.min(duration - 0.1, duration * fraction))).catch(() => null);
                    if (fs.existsSync(output)) frames.push({ path: output, source: path.basename(filename), time: Math.round(duration * fraction) });
                }
            } else if (frames.length < 2) {
                const output = path.join(tempDir, crypto.randomUUID() + ".jpg");
                await makeFrame(filename, output).catch(() => null);
                if (fs.existsSync(output)) frames.push({ path: output, source: path.basename(filename), time: null });
            }
        }
        if (!frames.length) throw new Error("Не удалось подготовить изображения для анализа. Проверьте FFmpeg и форматы файлов.");

        const content = [{
            type: "text",
            text: [
                "Ты опытный режиссёр монтажа и аналитик визуального стиля.",
                "Проанализируй примеры готового ролика и скриншоты монтажной программы. Определи воспроизводимые правила монтажа, а не просто перескажи картинки.",
                "Если видны скриншоты таймлайна, учитывай длину и порядок клипов, слои, переходы и расположение титров. Не выдумывай детали, которых не видно.",
                "Верни JSON со следующими полями:",
                "{",
                ' "name":"короткое название стиля на русском",',
                ' "description":"краткое описание до 350 символов",',
                ' "editingRules":"конкретные инструкции монтажёру до 1800 символов",',
                ' "pace":"fast|medium|slow",',
                ' "averageShotSeconds": число от 1 до 20,',
                ' "sceneOrder":["этапы последовательности сцен"],',
                ' "transitions":"описание переходов",',
                ' "color":"neutral|warm|cool|vivid|soft",',
                ' "titles":"описание титров и текста",',
                ' "music":"описание музыки и звука",',
                ' "mood":"настроение",',
                ' "confidence":"high|medium|low"',
                "}",
                "Пиши по-русски. Не делай выводов о личности людей в кадре. Не копируй защищённые логотипы или чужие персональные данные.",
                "",
                ...frames.map((frame, index) => "Референс " + (index + 1) + ": файл " + frame.source + (frame.time === null ? " (изображение/скриншот)" : " (примерно " + frame.time + " секунда ролика)"))
            ].join("\n")
        }];
        for (const frame of frames) {
            content.push({
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64," + fs.readFileSync(frame.path).toString("base64") }
            });
        }
        await waitForInputBudget(model, 5000);
        await waitForOutputBudget(model, 700);
        const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content }],
                temperature: 0.2,
                max_completion_tokens: 700,
                response_format: { type: "json_object" }
            }),
            signal: AbortSignal.timeout(90000)
        });
        const data = await response.json().catch(() => ({}));
        recordGroqResponse(storageDir, response, model, data.usage);
        if (!response.ok) {
            recordGroqError(storageDir, data.error?.message || "Groq HTTP " + response.status, model);
            const error = new Error(data.error?.message || "Groq вернул ошибку HTTP " + response.status);
            error.statusCode = response.status === 429 ? 503 : 502;
            throw error;
        }
        const raw = data.choices?.[0]?.message?.content;
        if (!raw) throw new Error("ИИ не вернул описание стиля.");
        const parsed = parseJson(raw);
        const pace = ["fast", "medium", "slow"].includes(parsed.pace) ? parsed.pace : "medium";
        const color = ["neutral", "warm", "cool", "vivid", "soft"].includes(parsed.color) ? parsed.color : "neutral";
        const seconds = Number(parsed.averageShotSeconds);
        const musicText = String(parsed.music || "").toLowerCase();
        const titlesText = String(parsed.titles || "").toLowerCase();
        const settings = normalizeSettings({
            ...DEFAULT_SETTINGS,
            captions: { ...DEFAULT_SETTINGS.captions, enabled: !/(без титр|без текст|no text|none)/i.test(titlesText) },
            effects: {
                ...DEFAULT_SETTINGS.effects,
                contrast: color === "vivid" ? 1.14 : color === "soft" ? 0.96 : 1,
                saturation: color === "vivid" ? 1.2 : color === "soft" ? 0.88 : 1,
                warmth: color === "warm" ? 0.2 : color === "cool" ? -0.15 : 0
            },
            audio: {
                ...DEFAULT_SETTINGS.audio,
                musicVolume: /(без музык|без музыки|no music)/i.test(musicText) ? 0 : pace === "fast" ? 0.22 : 0.15,
                fadeOut: true
            }
        });
        return {
            name: String(parsed.name || "Авторский стиль").slice(0, 80),
            description: String(parsed.description || "").slice(0, 500),
            editingRules: String(parsed.editingRules || "").slice(0, 2000),
            settings,
            sourceFiles: sources,
            analysis: {
                provider: "Groq",
                model,
                analyzedAt: new Date().toISOString(),
                referencesAnalyzed: frames.length,
                pace,
                averageShotSeconds: Number.isFinite(seconds) ? Math.max(1, Math.min(20, seconds)) : pace === "fast" ? 2.5 : pace === "slow" ? 6 : 4,
                sceneOrder: Array.isArray(parsed.sceneOrder) ? parsed.sceneOrder.map(String).slice(0, 12) : [],
                transitions: String(parsed.transitions || "").slice(0, 400),
                color,
                titles: String(parsed.titles || "").slice(0, 400),
                music: String(parsed.music || "").slice(0, 400),
                mood: String(parsed.mood || "").slice(0, 200),
                confidence: ["high", "medium", "low"].includes(parsed.confidence) ? parsed.confidence : "medium"
            }
        };
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

module.exports = { analyzeTrainingStyle };
