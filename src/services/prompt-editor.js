const fs = require("fs");
const path = require("path");
const { recordGroqResponse, recordGroqError, waitForOutputBudget, waitForInputBudget } = require("./groq-usage");

const DEFAULT_SETTINGS = Object.freeze({
    version: 1,
    captions: { enabled: false, text: "", fontSize: 38, fontFamily: "Arial", animation: "none", color: "#FFFFFF", outlineColor: "#ED91B5", outlineWidth: 3, position: "bottom" },
    effects: { brightness: 0, contrast: 1, saturation: 1, blur: 0, vignette: 0, warmth: 0 },
    audio: { originalVolume: 1, musicVolume: 0.16, fadeIn: false, fadeOut: false, normalize: true, noiseReduction: false, voiceEnhance: false, ducking: true },
    updatedAt: null
});

function clamp(value, min, max, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function safeColor(value, fallback) {
    return /^#[0-9a-f]{6}$/i.test(String(value || "")) ? String(value).toUpperCase() : fallback;
}

function normalizeSettings(input = {}) {
    const captions = input.captions || {};
    const effects = input.effects || {};
    const audio = input.audio || {};
    return {
        version: 1,
        captions: {
            enabled: Boolean(captions.enabled),
            text: String(captions.text || "").slice(0, 180),
            fontSize: Math.round(clamp(captions.fontSize, 18, 88, 38)),
            fontFamily: ["Arial", "Georgia", "Courier New", "Impact"].includes(captions.fontFamily) ? captions.fontFamily : "Arial",
            animation: ["none", "fade"].includes(captions.animation) ? captions.animation : "none",
            color: safeColor(captions.color, "#FFFFFF"),
            outlineColor: safeColor(captions.outlineColor, "#ED91B5"),
            outlineWidth: Math.round(clamp(captions.outlineWidth, 0, 8, 3)),
            position: ["top", "center", "bottom"].includes(captions.position) ? captions.position : "bottom"
        },
        effects: {
            brightness: clamp(effects.brightness, -0.3, 0.3, 0),
            contrast: clamp(effects.contrast, 0.5, 1.8, 1),
            saturation: clamp(effects.saturation, 0, 2, 1),
            blur: clamp(effects.blur, 0, 8, 0),
            vignette: clamp(effects.vignette, 0, 1, 0),
            warmth: clamp(effects.warmth, -1, 1, 0)
        },
        audio: {
            originalVolume: clamp(audio.originalVolume, 0, 2, 1),
            musicVolume: clamp(audio.musicVolume, 0, 1, 0.16),
            fadeIn: Boolean(audio.fadeIn),
            fadeOut: Boolean(audio.fadeOut),
            normalize: audio.normalize !== false,
            noiseReduction: Boolean(audio.noiseReduction),
            voiceEnhance: Boolean(audio.voiceEnhance),
            ducking: audio.ducking !== false
        },
        updatedAt: input.updatedAt || null
    };
}

function readSettings(projectPath) {
    const filename = path.join(projectPath, "analysis", "editor-settings.json");
    if (!fs.existsSync(filename)) return normalizeSettings(DEFAULT_SETTINGS);
    try {
        return normalizeSettings(JSON.parse(fs.readFileSync(filename, "utf8")));
    } catch (_) {
        return normalizeSettings(DEFAULT_SETTINGS);
    }
}

function saveSettings(projectPath, settings) {
    const normalized = normalizeSettings({ ...settings, updatedAt: new Date().toISOString() });
    const analysisDir = path.join(projectPath, "analysis");
    fs.mkdirSync(analysisDir, { recursive: true });
    fs.writeFileSync(path.join(analysisDir, "editor-settings.json"), JSON.stringify(normalized, null, 2), "utf8");
    return normalized;
}

async function interpretPrompt(prompt, currentSettings, storageDir = null) {
    const text = String(prompt || "").trim();
    if (!text || text.length > 1000) {
        const error = new Error("Напишите команду длиной от 1 до 1000 символов.");
        error.statusCode = 400;
        throw error;
    }
    const apiKey = String(process.env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
        const error = new Error("Для управления монтажом командами нужен настроенный GROQ_API_KEY.");
        error.statusCode = 503;
        throw error;
    }
    const model = String(process.env.GROQ_MODEL || "qwen/qwen3.8-27b").trim();
    await waitForInputBudget(model, 1500);
    await waitForOutputBudget(model, 450);
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
        body: JSON.stringify({
            model,
            temperature: 0.1,
            max_completion_tokens: 450,
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "system",
                    content: [
                        "Ты ассистент видеомонтажа DAZX. Преобразуй русскую команду пользователя в JSON с ключами explanation и settings.",
                        "settings содержит только изменяемые поля из схемы: captions.enabled boolean, captions.text string до 180 символов, captions.fontSize 18..88, captions.fontFamily Arial|Georgia|Courier New|Impact, captions.animation none|fade, captions.color и captions.outlineColor HEX #RRGGBB, captions.outlineWidth 0..8, captions.position top|center|bottom; effects.brightness -0.3..0.3, effects.contrast 0.5..1.8, effects.saturation 0..2, effects.blur 0..8, effects.vignette 0..1, effects.warmth -1..1; audio.originalVolume 0..2, audio.musicVolume 0..1, audio.fadeIn boolean, audio.fadeOut boolean, audio.normalize boolean, audio.noiseReduction boolean, audio.voiceEnhance boolean, audio.ducking boolean.",
                        "Отвечай компактно: explanation не длиннее 2 предложений, JSON только с реально изменёнными полями. Не придумывай неизвестные параметры. Если пользователь просит невозможное или неоднозначное, не меняй настройки и объясни это простыми словами. Обязательно прямо скажи, если запрос нельзя выполнить текущими средствами, и объясни почему. Не утверждай, что действие выполнено, если ты только подготовил план.",
                        "Этот модуль отвечает только за оформление: одна надпись поверх ролика (не полноценные субтитры из речи), яркость/контраст/насыщенность/размытие/виньетка/теплота, громкость исходного и фонового звука, нормализация громкости, шумоподавление, улучшение разборчивости голоса, приглушение музыки под речью, плавное начало и затухание звука. Команды о порядке клипов, обрезке, удалении, замене исходников и переходах обрабатываются отдельным монтажным модулем: не объявляй их невозможными и не добавляй их в settings. Если пользователь просит изменить музыку, но файл фоновой музыки не выбран в проекте, объясни ограничение и не делай вид, что музыка заменена.",
                        "Титры/надпись: это одна отдельная надпись поверх всего ролика, не автоматическая расшифровка речи. Если пользователь просит автоматически создать субтитры из речи, не включай пустую надпись: объясни, что это делается отдельной кнопкой «Создать субтитры» в блоке «Автоматические субтитры» редактора. Для команды о плавном появлении надписи используй captions.animation='fade'; для обычного появления — 'none'. Если пользователь просит включить уже заданный титр, установи captions.enabled=true.",
                        "Верни только корректный JSON."
                    ].join(" ")
                },
                {
                    role: "user",
                    content: JSON.stringify({ command: text, currentSettings })
                }
            ]
        }),
        signal: AbortSignal.timeout(45000)
    });
    const data = await response.json().catch(() => ({}));
    if (storageDir) recordGroqResponse(storageDir, response, model, data.usage);
    if (!response.ok) {
        if (storageDir) recordGroqError(storageDir, data.error?.message || "Groq HTTP " + response.status, model);
        const error = new Error(data.error?.message || "Сервис ИИ вернул HTTP " + response.status);
        error.statusCode = response.status === 429 ? 503 : 502;
        throw error;
    }
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) throw new Error("ИИ не вернул план изменений. Попробуйте переформулировать команду.");
    let parsed;
    try {
        const clean = String(raw).replace(/^\s*\x60{3}(?:json)?/i, "").replace(/\x60{3}\s*$/, "");
        parsed = JSON.parse(clean);
    } catch (_) {
        throw new Error("ИИ вернул некорректный план изменений. Попробуйте ещё раз.");
    }
    const patch = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {};
    const proposed = normalizeSettings({
        captions: { ...currentSettings.captions, ...(patch.captions || {}) },
        effects: { ...currentSettings.effects, ...(patch.effects || {}) },
        audio: { ...currentSettings.audio, ...(patch.audio || {}) }
    });
    return {
        explanation: String(parsed.explanation || "Подготовил изменения. Проверьте их перед применением.").slice(0, 400),
        settings: proposed,
        model
    };
}

module.exports = { DEFAULT_SETTINGS, normalizeSettings, readSettings, saveSettings, interpretPrompt };
