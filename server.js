
require("dotenv").config();

const express = require("express");
const multer = require("multer");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { analyzeProject, getMediaType } = require("./src/services/media-analysis");
const { analyzeAudioProject } = require("./src/services/audio-analysis");
const { getGroqUsage } = require("./src/services/groq-usage");
const { analyzeProjectWithGroq } = require("./src/services/groq-scene-analysis");
const { buildDraft } = require("./src/services/draft-builder");
const { readSettings, saveSettings, normalizeSettings, interpretPrompt } = require("./src/services/prompt-editor");
const { renderProject } = require("./src/services/video-render");
const { readTemplates, createTemplate, updateTemplate, deleteTemplate } = require("./src/services/templates");
const { transcribeProject, readSubtitles, buildTimelineSrt } = require("./src/services/subtitles");
const { createTelegramBot } = require("./src/services/telegram-bot");
const clientWorkspaces = require("./src/services/client-workspaces");
const { analyzeTrainingStyle } = require("./src/services/style-analysis");
const { interpretMontagePrompt } = require("./src/services/montage-editor");
const renderJobs = new Map();

const app = express();

app.use((req, res, next) => {
    const origin = req.headers.origin;
    const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
    const allowedOrigins = String(process.env.ALLOWED_ORIGINS || "")
        .split(",")
        .map(value => value.trim())
        .filter(Boolean);

    if (origin && !localOrigin.test(origin) && !allowedOrigins.includes(origin)) {
        return res.status(403).json({
            error: "Адрес сайта не добавлен в список разрешённых. Настройте ALLOWED_ORIGINS на сервере."
        });
    }
    next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const STORAGE_DIR = path.join(__dirname, "storage");
const PROJECTS_DIR = path.join(STORAGE_DIR, "projects");
const CLIENTS_DIR = path.join(STORAGE_DIR, "clients");

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(CLIENTS_DIR, { recursive: true });

function revisionProposalPath(projectPath) {
    return path.join(projectPath, "analysis", "telegram-revision-proposal.json");
}

function describeRevisionChanges(before, after) {
    const labels = {
        "captions.enabled": "Включение / выключение надписи",
        "captions.text": "Текст надписи",
        "captions.fontSize": "Размер текста",
        "captions.fontFamily": "Шрифт",
        "captions.animation": "Анимация появления текста",
        "captions.color": "Цвет текста",
        "captions.outlineColor": "Цвет обводки",
        "captions.outlineWidth": "Толщина обводки",
        "captions.position": "Положение надписи",
        "effects.brightness": "Яркость",
        "effects.contrast": "Контраст",
        "effects.saturation": "Насыщенность",
        "effects.blur": "Размытие",
        "effects.vignette": "Виньетка",
        "effects.warmth": "Теплота изображения",
        "audio.originalVolume": "Громкость исходного звука",
        "audio.musicVolume": "Громкость фоновой музыки",
        "audio.fadeIn": "Плавное начало звука",
        "audio.fadeOut": "Плавное затухание звука",
        "audio.normalize": "Выравнивание громкости",
        "audio.noiseReduction": "Шумоподавление",
        "audio.voiceEnhance": "Улучшение разборчивости голоса",
        "audio.ducking": "Автоматическое приглушение музыки под голосом"
    };
    const changes = [];
    for (const section of ["captions", "effects", "audio"]) {
        for (const [key, value] of Object.entries(after[section] || {})) {
            if (JSON.stringify(value) !== JSON.stringify(before[section] && before[section][key])) {
                const label = labels[section + "." + key] || (section + "." + key);
                let display = value;
                if (typeof value === "boolean") display = value ? "да" : "нет";
                if (typeof value === "string" && value.startsWith("#")) display = value;
                changes.push(label + ": " + display);
            }
        }
    }
    return changes;
}

async function prepareTelegramRevision(projectId, note) {
    if (!safeId(projectId)) throw new Error("Некорректный ID проекта.");
    const projectPath = path.join(PROJECTS_DIR, projectId);
    if (!fs.existsSync(path.join(projectPath, "project.json"))) throw new Error("Проект не найден.");
    const current = readSettings(projectPath);
    const draftPath = path.join(projectPath, "analysis", "draft.json");
    if (!fs.existsSync(draftPath)) throw new Error("Сначала создайте черновик ролика. После этого бот сможет управлять его таймлайном.");
    const currentDraft = JSON.parse(fs.readFileSync(draftPath, "utf8"));
    // Route the request to only the relevant Groq specialist. This avoids
    // paying for a second interpretation when the user asks only about sound or only about the timeline.
    const montageIntent = /(фрагмент|клип|сцен|таймлайн|порядок|перестав|обреж|обрез|удал|замен|переход|dissolve|wipe|slider|секунд)/i.test(String(note));
    const audioVisualIntent = /(звук|громк|музык|шум|голос|реч|аудио|титр|надпис|ярк|контраст|цвет|насыщ|размыт|виньет|тепл|затух|субтитр|fade.?in)/i.test(String(note));
    const runSettings = audioVisualIntent || !montageIntent;
    const runMontage = montageIntent || !audioVisualIntent;
    const interpreted = runSettings
        ? await interpretPrompt(note, current, STORAGE_DIR)
        : { settings: current, explanation: "Настройки оформления и звука не менялись." };
    const montage = runMontage
        ? await interpretMontagePrompt(projectPath, note, currentDraft)
        : { draft: currentDraft, changes: [], hasChanges: false, explanation: "Монтажная последовательность не менялась." };
    const changes = describeRevisionChanges(current, interpreted.settings);
    const allChanges = [...changes, ...(montage.changes || [])];
    const limitations = allChanges.length
        ? ""
        : (runMontage ? montage.explanation : interpreted.explanation || "Не удалось определить конкретное изменение.");
    const proposal = {
        projectId,
        createdAt: new Date().toISOString(),
        note: String(note).slice(0, 1500),
        explanation: montage.hasChanges ? montage.explanation : (runSettings ? interpreted.explanation : montage.explanation),
        settings: interpreted.settings,
        draft: montage.draft,
        changes: allChanges,
        limitations
    };
    fs.mkdirSync(path.dirname(revisionProposalPath(projectPath)), { recursive: true });
    fs.writeFileSync(revisionProposalPath(projectPath), JSON.stringify(proposal, null, 2), "utf8");
    return { explanation: proposal.explanation, changes: allChanges, limitations };
}

async function applyTelegramRevision(projectId, onProgress = () => {}) {
    if (!safeId(projectId)) throw new Error("Некорректный ID проекта.");
    const projectPath = path.join(PROJECTS_DIR, projectId);
    const proposalPath = revisionProposalPath(projectPath);
    if (!fs.existsSync(proposalPath)) throw new Error("Предложение правок не найдено или уже применено. Отправьте комментарий ещё раз.");
    const proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
    if (proposal.projectId !== projectId || !proposal.settings || !proposal.draft) throw new Error("Предложение правок повреждено. Запросите новый план.");
    const previous = readSettings(projectPath);
    const draftPath = path.join(projectPath, "analysis", "draft.json");
    const previousDraft = fs.readFileSync(draftPath, "utf8");
    saveSettings(projectPath, proposal.settings);
    fs.writeFileSync(draftPath, JSON.stringify(proposal.draft, null, 2), "utf8");
    try {
        onProgress({ progress: 5, message: "Применяю монтажные правки и настройки…" });
        const result = await renderProject(projectPath, projectId, progress => onProgress(progress));
        const projectFile = path.join(projectPath, "project.json");
        const project = JSON.parse(fs.readFileSync(projectFile, "utf8"));
        project.status = "rendered";
        project.renderedAt = new Date().toISOString();
        project.revisionAppliedAt = project.renderedAt;
        fs.writeFileSync(projectFile, JSON.stringify(project, null, 2), "utf8");
        const reviewPath = path.join(projectPath, "analysis", "telegram-review.json");
        let review = { history: [] };
        try { review = JSON.parse(fs.readFileSync(reviewPath, "utf8")); } catch (_) {}
        review.status = "pending";
        review.updatedAt = project.renderedAt;
        review.revisionNote = proposal.note;
        review.history = Array.isArray(review.history) ? review.history : [];
        review.history.push({ action: "revision_rendered", note: proposal.note, at: project.renderedAt });
        fs.writeFileSync(reviewPath, JSON.stringify(review, null, 2), "utf8");
        fs.rmSync(proposalPath, { force: true });
        const completed = { ...result, telegramStatus: "pending" };
        renderJobs.set(projectId, completed);
        return result;
    } catch (error) {
        saveSettings(projectPath, previous);
        fs.writeFileSync(draftPath, previousDraft, "utf8");
        throw error;
    }
}

const telegramBot = createTelegramBot({
    projectsDir: PROJECTS_DIR,
    getWorkspaceStyles: () => clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR).styles,
    getWorkspaceOverview: () => clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR),
    getTemplates: () => readTemplates(STORAGE_DIR),
    getGroqUsage: () => getGroqUsage(STORAGE_DIR),
    uploadWorkspaceMedia: (buffer, originalName) => {
        const workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR);
        const extension = path.extname(String(originalName || "")).toLowerCase();
        if (!clientWorkspaces.MEDIA_EXTENSIONS.has(extension)) {
            throw new Error("Этот формат не поддерживается. Отправьте видео, фото или аудио.");
        }
        const safeName = path.basename(String(originalName || "media" + extension))
            .replace(/[<>:"/\\|?*]/g, "_").replace(/[\u0000-\u001F]/g, "_").slice(-140);
        const storedName = Date.now() + "-" + crypto.randomUUID() + "-" + (safeName || "media" + extension);
        const folder = clientWorkspaces.getClientFolder(STORAGE_DIR, workspace.id, "materials");
        fs.writeFileSync(path.join(folder, storedName), buffer);
        return { name: safeName, size: buffer.length };
    },
    createWorkspaceProject: (styleId, musicFilename) => {
        const workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR);
        if (typeof styleId === "string" && styleId.startsWith("template:")) {
            const templateId = styleId.slice("template:".length);
            const template = readTemplates(STORAGE_DIR).find(item => item.id === templateId);
            if (!template) throw new Error("Выбранный шаблон не найден. Обновите список шаблонов.");
            const project = clientWorkspaces.createProjectFromClient(STORAGE_DIR, PROJECTS_DIR, workspace.id, { styleId: null });
            const projectPath = path.join(PROJECTS_DIR, project.id);
            saveSettings(projectPath, template.settings);
            const projectFile = path.join(projectPath, "project.json");
            const saved = JSON.parse(fs.readFileSync(projectFile, "utf8"));
            if (musicFilename) {
                if (getMediaType(musicFilename) !== "audio" || !fs.existsSync(path.join(projectPath, "files", musicFilename))) {
                    throw new Error("Выбранная музыкальная дорожка не найдена в Materials.");
                }
                saved.defaultMusicFilename = musicFilename;
            }
            saved.templateId = template.id;
            saved.templateName = template.name;
            saved.styleName = template.name;
            saved.styleProfile = {
                name: template.name,
                description: template.description,
                editingRules: "Применяй монтажный пресет «" + template.name + "»: темп " + template.montage.pace +
                    ", средняя длина плана " + template.montage.averageShotSeconds + " сек." +
                    (template.montage.transition ? ", переход " + template.montage.transition.name + " длительностью " + template.montage.transition.duration + " сек." : ", без автоматических переходов."),
                analysis: {
                    provider: "Template",
                    pace: template.montage.pace,
                    averageShotSeconds: template.montage.averageShotSeconds,
                    defaultTransition: template.montage.transition
                },
                feedback: []
            };
            fs.writeFileSync(projectFile, JSON.stringify(saved, null, 2), "utf8");
            return { ...project, templateId: template.id, templateName: template.name, styleName: template.name };
        }
        const project = clientWorkspaces.createProjectFromClient(STORAGE_DIR, PROJECTS_DIR, workspace.id, { styleId });
        if (musicFilename) {
            const projectPath = path.join(PROJECTS_DIR, project.id);
            if (getMediaType(musicFilename) !== "audio" || !fs.existsSync(path.join(projectPath, "files", musicFilename))) {
                throw new Error("Выбранная музыкальная дорожка не найдена в Materials.");
            }
            const projectFile = path.join(projectPath, "project.json");
            const saved = JSON.parse(fs.readFileSync(projectFile, "utf8"));
            saved.defaultMusicFilename = musicFilename;
            fs.writeFileSync(projectFile, JSON.stringify(saved, null, 2), "utf8");
        }
        return project;
    },
    runAutomaticWorkflow,
    prepareRevision: prepareTelegramRevision,
    applyRevision: applyTelegramRevision,
    learnFromRevision: (project, note) => clientWorkspaces.learnFromRevision(STORAGE_DIR, project, note),
    onTelegramDelivery: (projectId, sent, message) => {
        const projectPath = path.join(PROJECTS_DIR, projectId);
        const statusPath = path.join(projectPath, "analysis", "render-status.json");
        if (!fs.existsSync(statusPath)) return;
        let current = {};
        try { current = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch (_) {}
        const updated = {
            ...current,
            telegramStatus: sent ? "sent" : "not_sent",
            telegramMessage: sent ? "Видео успешно отправлено в Telegram." : String(message || "Видео не удалось отправить в Telegram.")
        };
        renderJobs.set(projectId, updated);
        fs.writeFileSync(statusPath, JSON.stringify(updated, null, 2), "utf8");
    }
});

async function runAutomaticWorkflow(projectId, update = () => {}) {
    if (!safeId(projectId)) throw new Error("Некорректный ID проекта.");
    const projectPath = path.join(PROJECTS_DIR, projectId);
    if (!fs.existsSync(path.join(projectPath, "project.json"))) throw new Error("Проект не найден.");

    update("Проверяю исходники и подготавливаю кадры…");
    await analyzeProject(projectPath, projectId);

    update("Проверяю звук, тишину и уровни громкости…");
    await analyzeAudioProject(projectPath, projectId);

    update(process.env.GROQ_API_KEY
        ? "ИИ изучает сцены и выбирает удачные моменты…"
        : "ИИ-ключ не настроен. Подбираю фрагменты локально…");
    await analyzeProjectWithGroq(projectPath, projectId);

    update("Формирую последовательность ролика и применяю выбранный стиль…");
    const draft = buildDraft(projectPath, projectId);
    if (!draft.clips || !draft.clips.length) throw new Error("Не удалось подобрать фрагменты для монтажа.");

    update("Собираю видео. Это может занять несколько минут…");
    const statusPath = path.join(projectPath, "analysis", "render-status.json");
    const initial = {
        status: "processing",
        progress: 3,
        message: "Автоматический монтаж запущен…",
        projectId,
        startedAt: new Date().toISOString()
    };
    renderJobs.set(projectId, initial);
    fs.writeFileSync(statusPath, JSON.stringify(initial, null, 2), "utf8");

    const result = await renderProject(projectPath, projectId, progress => {
        const next = { ...initial, ...progress, status: progress.status === "completed" ? "completed" : "processing" };
        renderJobs.set(projectId, next);
        fs.writeFileSync(statusPath, JSON.stringify(next, null, 2), "utf8");
        if (progress.message) update(progress.message + (Number.isFinite(Number(progress.progress)) ? " · " + Math.round(progress.progress) + "%" : ""));
    });

    const completed = {
        ...result,
        telegramStatus: "sending",
        telegramMessage: "Экспорт завершён. Отправляем файл в Telegram…"
    };
    renderJobs.set(projectId, completed);
    fs.writeFileSync(statusPath, JSON.stringify(completed, null, 2), "utf8");
    const projectFile = path.join(projectPath, "project.json");
    const project = JSON.parse(fs.readFileSync(projectFile, "utf8"));
    project.status = "rendered";
    project.renderedAt = new Date().toISOString();
    fs.writeFileSync(projectFile, JSON.stringify(project, null, 2), "utf8");
    return result;
}

function checkFFmpeg() {
    return new Promise((resolve) => {
        execFile("ffmpeg", ["-version"], (error, stdout) => {
            if (error) {
                return resolve({
                    installed: false,
                    version: null
                });
            }

            resolve({
                installed: true,
                version: stdout.split("\n")[0].trim()
            });
        });
    });
}

function readProjects() {
    const folders = fs.readdirSync(PROJECTS_DIR, {
        withFileTypes: true
    });

    return folders
        .filter(folder => folder.isDirectory())
        .map(folder => {
            const projectPath = path.join(PROJECTS_DIR, folder.name);
            const infoPath = path.join(projectPath, "project.json");

            if (!fs.existsSync(infoPath)) {
                return null;
            }

            const project = JSON.parse(
                fs.readFileSync(infoPath, "utf8")
            );

            const filesPath = path.join(projectPath, "files");
            const files = fs.existsSync(filesPath)
                ? fs.readdirSync(filesPath).filter(file => {
                    return fs.statSync(path.join(filesPath, file)).isFile();
                })
                : [];

            return {
                ...project,
                files
            };
        })
        .filter(Boolean)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function safeId(value) {
    return /^[a-f0-9-]{36}$/i.test(value);
}

// Сбрасываем результаты анализа, но сохраняем настройки оформления проекта.
function invalidateAnalysis(projectPath) {
    const analysisDir = path.join(projectPath, "analysis");
    const settingsPath = path.join(analysisDir, "editor-settings.json");
    let savedSettings = null;
    if (fs.existsSync(settingsPath)) {
        try { savedSettings = fs.readFileSync(settingsPath, "utf8"); } catch (_) {}
    }
    fs.rmSync(analysisDir, { recursive: true, force: true });
    if (savedSettings !== null) {
        fs.mkdirSync(analysisDir, { recursive: true });
        fs.writeFileSync(settingsPath, savedSettings, "utf8");
    }
}

function rejectWhileRendering(req, res, next) {
    const active = renderJobs.get(req.params.id);
    if (active && active.status === "processing") {
        return res.status(409).json({
            error: "Дождитесь завершения сборки видео, прежде чем запускать подготовку заново."
        });
    }
    next();
}

const storage = multer.diskStorage({
    destination: (req, file, callback) => {
        if (!safeId(req.params.id)) {
            return callback(new Error("Некорректный ID проекта"));
        }

        const projectPath = path.join(
            PROJECTS_DIR,
            req.params.id,
            "files"
        );

        fs.mkdirSync(projectPath, { recursive: true });
        callback(null, projectPath);
    },

    filename: (req, file, callback) => {
        const extension = path.extname(file.originalname)
            .replace(/[^a-zA-Z0-9.]/g, "");

        callback(
            null,
            Date.now() + "-" + crypto.randomUUID() + extension
        );
    }
});

const upload = multer({
    storage,
    limits: {
        fileSize: 1024 * 1024 * 500,
        files: 30
    },
    fileFilter: (req, file, callback) => {
        if (!getMediaType(file.originalname)) {
            return callback(new Error("Этот формат пока не поддерживается. Добавьте видео, фото или аудио."));
        }
        callback(null, true);
    }
});

const clientUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, callback) => {
            try {
                const section = req.params.section;
                if (!["materials", "training"].includes(section)) {
                    return callback(new Error("Неизвестный тип папки клиента."));
                }
                callback(null, clientWorkspaces.getClientFolder(STORAGE_DIR, req.params.id, section));
            } catch (error) {
                callback(error);
            }
        },
        filename: (req, file, callback) => {
            const original = path.basename(file.originalname).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").slice(-150);
            callback(null, Date.now() + "-" + crypto.randomUUID() + "-" + (original || "media"));
        }
    }),
    limits: { fileSize: 1024 * 1024 * 500, files: 50 },
    fileFilter: (req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();
        if (!clientWorkspaces.MEDIA_EXTENSIONS.has(extension)) {
            return callback(new Error("Этот формат не поддерживается. Добавьте видео, фото или аудио."));
        }
        if (req.params.section === "training" && !clientWorkspaces.VISUAL_EXTENSIONS.has(extension)) {
            return callback(new Error("Для папки обучения добавляйте готовые видео и скриншоты."));
        }
        callback(null, true);
    }
});

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/status", async (req, res) => {
    const ffmpeg = await checkFFmpeg();

    res.json({
        server: "online",
        ffmpeg: ffmpeg.installed ? "online" : "not_installed",
        ffmpeg_version: ffmpeg.version,
        yandex: "not_connected",
        ai: process.env.GROQ_API_KEY ? "groq_configured" : "local_ready",
        ai_provider: process.env.GROQ_API_KEY ? "Groq" : "Локальный анализ",
        ai_model: process.env.GROQ_API_KEY ? (process.env.GROQ_MODEL || "qwen/qwen3.8-27b") : null,
        telegram: telegramBot.configured ? (process.env.TELEGRAM_CHAT_ID ? "connected" : "needs_chat_id") : "not_configured"
    });
});



app.get("/workspace", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "clients.html"));
});

app.get("/api/workspace", (req, res) => {
    try { res.json(clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR)); }
    catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось открыть рабочее пространство." }); }
});

app.post("/api/workspace/:section", (req, res) => {
    if (!["materials", "training"].includes(req.params.section)) {
        return res.status(400).json({ error: "Неизвестная папка рабочего пространства." });
    }
    let workspace;
    try { workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR); }
    catch (error) { return res.status(500).json({ error: error.message }); }
    req.params.id = workspace.id;
    clientUpload.array("files", 50)(req, res, error => {
        if (error) return res.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "Файл слишком большой. Максимум 500 МБ." : error.message });
        try {
            res.status(201).json({
                success: true,
                uploaded: (req.files || []).map(file => ({ name: file.originalname, storedName: file.filename, size: file.size })),
                workspace: clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR)
            });
        } catch (_) { res.status(500).json({ error: "Файлы загружены, но не удалось обновить рабочее пространство." }); }
    });
});

app.post("/api/workspace/analyze-style", async (req, res) => {
    try {
        const workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR);
        const result = await analyzeTrainingStyle(STORAGE_DIR, workspace.id);
        res.json(result);
    } catch (error) {
        res.status(error.statusCode || 502).json({ error: error.message || "Не удалось проанализировать примеры." });
    }
});

app.post("/api/workspace/styles", (req, res) => {
    try {
        const workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR);
        res.status(201).json(clientWorkspaces.createStyle(STORAGE_DIR, workspace.id, req.body || {}));
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось сохранить стиль." }); }
});

app.post("/api/workspace/projects", (req, res) => {
    try {
        const workspace = clientWorkspaces.getOrCreateDefaultWorkspace(STORAGE_DIR);
        const project = clientWorkspaces.createProjectFromClient(STORAGE_DIR, PROJECTS_DIR, workspace.id, req.body || {});
        res.status(201).json(project);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось создать проект из материалов." }); }
});

app.get("/clients", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "clients.html"));
});

app.get("/api/clients", (req, res) => {
    try { res.json(clientWorkspaces.listClients(STORAGE_DIR)); }
    catch (error) { console.error(error); res.status(500).json({ error: "Не удалось загрузить клиентов." }); }
});

app.post("/api/clients", (req, res) => {
    try { res.status(201).json(clientWorkspaces.createClient(STORAGE_DIR, req.body || {})); }
    catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось создать клиента." }); }
});

app.get("/api/clients/:id", (req, res) => {
    try {
        const client = clientWorkspaces.getClient(STORAGE_DIR, req.params.id);
        if (!client) return res.status(404).json({ error: "Клиент не найден." });
        res.json(client);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message }); }
});

app.post("/api/clients/:id/:section", (req, res, next) => {
    if (!clientWorkspaces.isValidClientId(req.params.id)) return res.status(400).json({ error: "Некорректный ID клиента." });
    if (!["materials", "training"].includes(req.params.section)) return res.status(400).json({ error: "Неизвестная папка клиента." });
    try {
        if (!clientWorkspaces.getClient(STORAGE_DIR, req.params.id)) return res.status(404).json({ error: "Клиент не найден." });
    } catch (error) { return res.status(error.statusCode || 500).json({ error: error.message }); }
    clientUpload.array("files", 50)(req, res, error => {
        if (error) return res.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "Файл слишком большой. Максимум 500 МБ." : error.message });
        try {
            res.status(201).json({
                success: true,
                uploaded: (req.files || []).map(file => ({ name: file.originalname, storedName: file.filename, size: file.size })),
                client: clientWorkspaces.getClient(STORAGE_DIR, req.params.id)
            });
        } catch (saveError) { res.status(500).json({ error: "Файлы загружены, но не удалось обновить карточку клиента." }); }
    });
});

app.post("/api/clients/:id/styles", (req, res) => {
    try { res.status(201).json(clientWorkspaces.createStyle(STORAGE_DIR, req.params.id, req.body || {})); }
    catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось сохранить стиль." }); }
});

app.put("/api/clients/:id/styles/:styleId", (req, res) => {
    try {
        const style = clientWorkspaces.updateStyle(STORAGE_DIR, req.params.id, req.params.styleId, req.body || {});
        if (!style) return res.status(404).json({ error: "Стиль не найден." });
        res.json(style);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось обновить стиль." }); }
});

app.post("/api/clients/:id/projects", (req, res) => {
    try {
        const project = clientWorkspaces.createProjectFromClient(STORAGE_DIR, PROJECTS_DIR, req.params.id, req.body || {});
        res.status(201).json(project);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message || "Не удалось создать проект из материалов клиента." }); }
});

app.get("/api/projects", (req, res) => {
    try {
        res.json(readProjects());
    } catch (error) {
        console.error(error);
        res.status(500).json({
            error: "Не удалось получить проекты"
        });
    }
});

app.post("/api/projects", (req, res) => {
    try {
        const name = String(req.body.name || "").trim();

        if (!name || name.length > 100) {
            return res.status(400).json({
                error: "Название должно содержать от 1 до 100 символов"
            });
        }

        const templateId = String(req.body.templateId || "clean");
        const template = readTemplates(path.join(__dirname, "storage")).find(item => item.id === templateId);
        if (!template) {
            return res.status(400).json({ error: "Выбранный шаблон не найден. Обновите страницу и выберите стиль ещё раз." });
        }

        const id = crypto.randomUUID();
        const projectPath = path.join(PROJECTS_DIR, id);

        fs.mkdirSync(path.join(projectPath, "files"), {
            recursive: true
        });

        const project = {
            id,
            name,
            templateId: template.id,
            templateName: template.name,
            status: "created",
            createdAt: new Date().toISOString()
        };

        fs.writeFileSync(
            path.join(projectPath, "project.json"),
            JSON.stringify(project, null, 2),
            "utf8"
        );
        saveSettings(projectPath, template.settings);

        res.status(201).json({
            ...project,
            files: []
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({
            error: "Не удалось создать проект"
        });
    }
});

// Полное удаление проекта и всех его материалов
app.delete("/api/projects/:id", (req, res) => {
    try {
        if (!safeId(req.params.id)) {
            return res.status(400).json({ error: "Некорректный ID проекта" });
        }

        const active = renderJobs.get(req.params.id);
        if (active && active.status === "processing") {
            return res.status(409).json({
                error: "Нельзя удалить проект во время сборки видео. Дождитесь завершения экспорта."
            });
        }

        const projectPath = path.resolve(PROJECTS_DIR, req.params.id);
        const projectsRoot = path.resolve(PROJECTS_DIR);
        if (!projectPath.startsWith(projectsRoot + path.sep)) {
            return res.status(400).json({ error: "Некорректный путь проекта" });
        }

        if (!fs.existsSync(path.join(projectPath, "project.json"))) {
            return res.status(404).json({ error: "Проект не найден" });
        }

        fs.rmSync(projectPath, { recursive: true, force: false });
        renderJobs.delete(req.params.id);

        res.json({ success: true, deletedId: req.params.id });
    } catch (error) {
        console.error("Ошибка удаления проекта:", error);
        res.status(500).json({ error: "Не удалось удалить проект и его файлы" });
    }
});

app.post(
    "/api/projects/:id/upload",
    (req, res, next) => {
        if (!safeId(req.params.id)) {
            return res.status(400).json({
                error: "Некорректный ID проекта"
            });
        }

        const activeRender = renderJobs.get(req.params.id);
        if (activeRender && activeRender.status === "processing") {
            return res.status(409).json({ error: "Дождитесь завершения сборки видео, прежде чем добавлять новые материалы." });
        }

        const projectPath = path.join(
            PROJECTS_DIR,
            req.params.id
        );

        if (!fs.existsSync(path.join(projectPath, "project.json"))) {
            return res.status(404).json({
                error: "Проект не найден"
            });
        }

        next();
    },
    (req, res, next) => {
        upload.array("files", 30)(req, res, error => {
            if (error) {
                return res.status(400).json({
                    error: error.code === "LIMIT_FILE_SIZE"
                        ? "Файл слишком большой. Максимум 500 МБ."
                        : error.message
                });
            }

            next();
        });
    },
    (req, res) => {
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const indexPath = path.join(projectPath, "files-index.json");
        let fileIndex = {};
        if (fs.existsSync(indexPath)) {
            try { fileIndex = JSON.parse(fs.readFileSync(indexPath, "utf8")); } catch (_) {}
        }
        req.files.forEach(file => { fileIndex[file.filename] = file.originalname; });
        fs.writeFileSync(indexPath, JSON.stringify(fileIndex, null, 2), "utf8");
        const selectionPath = path.join(projectPath, "media-selection.json");
        if (fs.existsSync(selectionPath)) {
            try {
                const selected = new Set(JSON.parse(fs.readFileSync(selectionPath, "utf8")));
                req.files.forEach(file => selected.add(file.filename));
                fs.writeFileSync(selectionPath, JSON.stringify([...selected], null, 2), "utf8");
            } catch (_) {}
        }
        // Новые исходники делают прежний анализ и черновик устаревшими.
        invalidateAnalysis(projectPath);
        renderJobs.delete(req.params.id);
        res.status(201).json({
            success: true,
            files: req.files.map(file => ({
                name: file.originalname,
                storedName: file.filename,
                size: file.size
            }))
        });
    }
);


// ДАННЫЕ ОТДЕЛЬНОГО ПРОЕКТА
app.get("/api/projects/:id", (req, res) => {
    try {
        if (!safeId(req.params.id)) {
            return res.status(400).json({ error: "Некорректный ID проекта" });
        }

        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const infoPath = path.join(projectPath, "project.json");

        if (!fs.existsSync(infoPath)) {
            return res.status(404).json({ error: "Проект не найден" });
        }

        const project = JSON.parse(fs.readFileSync(infoPath, "utf8"));
        const filesPath = path.join(projectPath, "files");
        const indexPath = path.join(projectPath, "files-index.json");
        let fileIndex = {};
        if (fs.existsSync(indexPath)) {
            try { fileIndex = JSON.parse(fs.readFileSync(indexPath, "utf8")); } catch (_) {}
        }
        const analysisPath = path.join(projectPath, "analysis", "analysis.json");
        let analysisByFile = new Map();
        if (fs.existsSync(analysisPath)) {
            try {
                const analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
                analysisByFile = new Map((analysis.files || []).map(item => [item.filename, item]));
            } catch (_) {}
        }
        const selectionPath = path.join(projectPath, "media-selection.json");
        let selectedFiles = null;
        if (fs.existsSync(selectionPath)) {
            try { selectedFiles = new Set(JSON.parse(fs.readFileSync(selectionPath, "utf8"))); } catch (_) {}
        }
        const files = fs.existsSync(filesPath)
            ? fs.readdirSync(filesPath, { withFileTypes: true })
                .filter(item => item.isFile())
                .map(item => {
                    const fullPath = path.join(filesPath, item.name);
                    const stat = fs.statSync(fullPath);
                    const details = analysisByFile.get(item.name) || null;
                    return {
                        name: fileIndex[item.name] || item.name,
                        storedName: item.name,
                        selected: selectedFiles ? selectedFiles.has(item.name) : true,
                        size: stat.size,
                        modifiedAt: stat.mtime.toISOString(),
                        mediaType: getMediaType(item.name),
                        analysisStatus: details ? details.status : "not_analyzed",
                        duration: details ? Number(details.duration || 0) : null,
                        width: details && details.video ? details.video.width : null,
                        height: details && details.video ? details.video.height : null,
                        fps: details && details.video ? details.video.fps : null,
                        videoCodec: details && details.video ? details.video.codec : null,
                        audioCodec: details && details.audio ? details.audio.codec : null,
                        frameCount: details ? Number(details.frameCount || 0) : 0,
                        message: details ? details.message || null : null,
                        url: `/api/projects/${req.params.id}/files/${encodeURIComponent(item.name)}`
                    };
                })
            : [];

        res.json({ ...project, files });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Не удалось открыть проект" });
    }
});

// Выбор исходников, которые участвуют в анализе и автоматическом черновике
app.put("/api/projects/:id/media-selection", rejectWhileRendering, (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const filesDir = path.join(projectPath, "files");
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const names = Array.isArray(req.body.files) ? [...new Set(req.body.files.map(String))] : [];
        if (!names.length) return res.status(400).json({ error: "Выберите хотя бы один исходный файл." });
        if (!names.some(name => ["video", "image"].includes(getMediaType(name)))) {
            return res.status(400).json({ error: "Для создания ролика оставьте выбранным хотя бы одно видео или фото." });
        }
        for (const name of names) {
            if (path.basename(name) !== name || !fs.existsSync(path.join(filesDir, name)) || !fs.statSync(path.join(filesDir, name)).isFile()) {
                return res.status(400).json({ error: "В списке выбранных материалов есть отсутствующий файл." });
            }
        }
        fs.writeFileSync(path.join(projectPath, "media-selection.json"), JSON.stringify(names, null, 2), "utf8");
        invalidateAnalysis(projectPath);
        renderJobs.delete(req.params.id);
        res.json({ success: true, selected: names.length });
    } catch (error) {
        console.error("Ошибка сохранения выбора исходников:", error);
        res.status(500).json({ error: "Не удалось сохранить выбор материалов." });
    }
});

// Удаление одного исходного материала проекта
app.delete("/api/projects/:id/files/:filename", rejectWhileRendering, (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const filesDir = path.resolve(projectPath, "files");
        const filename = path.basename(req.params.filename);
        const filePath = path.resolve(filesDir, filename);
        if (!filePath.startsWith(filesDir + path.sep) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return res.status(404).json({ error: "Материал не найден" });
        }
        fs.unlinkSync(filePath);
        const selectionPath = path.join(projectPath, "media-selection.json");
        if (fs.existsSync(selectionPath)) {
            try {
                const selected = JSON.parse(fs.readFileSync(selectionPath, "utf8")).filter(name => name !== filename);
                fs.writeFileSync(selectionPath, JSON.stringify(selected, null, 2), "utf8");
            } catch (_) {}
        }
        renderJobs.delete(req.params.id);
        const indexPath = path.join(projectPath, "files-index.json");
        if (fs.existsSync(indexPath)) {
            let index = {};
            try { index = JSON.parse(fs.readFileSync(indexPath, "utf8")); } catch (_) {}
            delete index[filename];
            fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), "utf8");
        }
        invalidateAnalysis(projectPath);
        res.json({ success: true, deleted: filename, message: "Материал удалён. Анализ проекта нужно выполнить заново." });
    } catch (error) {
        console.error("Ошибка удаления материала:", error);
        res.status(500).json({ error: "Не удалось удалить материал" });
    }
});

// Просмотр и скачивание материалов проекта
app.get("/api/projects/:id/files/:filename", (req, res) => {
    try {
        if (!safeId(req.params.id)) {
            return res.status(400).json({ error: "Некорректный ID проекта" });
        }

        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const filesPath = path.resolve(projectPath, "files");
        const filename = path.basename(req.params.filename);
        const filePath = path.resolve(filesPath, filename);

        if (!filePath.startsWith(filesPath + path.sep) || !fs.existsSync(filePath) ||
            !fs.statSync(filePath).isFile()) {
            return res.status(404).json({ error: "Файл не найден" });
        }

        res.sendFile(filePath, {
            headers: { "Content-Disposition": "inline" }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Не удалось открыть файл" });
    }
});

// Общая библиотека шаблонов оформления
app.get("/api/templates", (req, res) => res.json(readTemplates(path.join(__dirname, "storage"))));
app.post("/api/templates", (req, res) => {
    try {
        const template = createTemplate(path.join(__dirname, "storage"), req.body || {});
        res.status(201).json({ success: true, template });
    } catch (error) {
        res.status(400).json({ error: error.message || "Не удалось создать шаблон" });
    }
});
app.put("/api/templates/:id", (req, res) => {
    try {
        const template = updateTemplate(path.join(__dirname, "storage"), String(req.params.id), req.body || {});
        if (!template) return res.status(404).json({ error: "Пользовательский шаблон не найден" });
        res.json({ success: true, template });
    } catch (error) {
        res.status(400).json({ error: error.message || "Не удалось обновить шаблон" });
    }
});
app.delete("/api/templates/:id", (req, res) => {
    if (!deleteTemplate(path.join(__dirname, "storage"), String(req.params.id))) {
        return res.status(400).json({ error: "Встроенные шаблоны нельзя удалить или шаблон не найден." });
    }
    res.json({ success: true });
});

// Редактируемая монтажная последовательность
app.get("/api/projects/:id/timeline", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const draftPath = path.join(PROJECTS_DIR, req.params.id, "analysis", "draft.json");
    if (!fs.existsSync(draftPath)) return res.status(404).json({ error: "Сначала подготовьте черновик." });
    res.json(JSON.parse(fs.readFileSync(draftPath, "utf8")));
});
app.put("/api/projects/:id/timeline", rejectWhileRendering, (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        const draftPath = path.join(projectPath, "analysis", "draft.json");
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        if (!fs.existsSync(draftPath)) return res.status(404).json({ error: "Черновик не найден" });
        if (!Array.isArray(req.body.clips) || req.body.clips.length < 1 || req.body.clips.length > 30) {
            return res.status(400).json({ error: "В монтажной последовательности должно быть от 1 до 30 фрагментов." });
        }
        const draft = JSON.parse(fs.readFileSync(draftPath, "utf8"));
        const filesDir = path.join(projectPath, "files");
        const next = [];
        for (const raw of req.body.clips) {
            const filename = String(raw.filename || "");
            const startTime = Number(raw.startTime);
            const endTime = Number(raw.endTime);
            const mediaType = getMediaType(filename);
            if ((raw.isImage && mediaType !== "image") || (!raw.isImage && mediaType !== "video")) {
                return res.status(400).json({ error: "В таймлайн можно добавлять только видеофрагменты и фотографии." });
            }
            if (!filename || path.basename(filename) !== filename || !fs.existsSync(path.join(filesDir, filename)) ||
                !Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime < 0 || endTime <= startTime ||
                (!raw.isImage && endTime - startTime < 0.3) || endTime - startTime > 120) {
                return res.status(400).json({ error: "Один из фрагментов содержит некорректные границы или исходный файл отсутствует." });
            }
            const base = (draft.clips || []).find(item => {
                if (item.filename !== filename) return false;
                const low = Number(item.sourceStartTime ?? item.startTime);
                const high = Number(item.sourceEndTime ?? item.endTime);
                return raw.isImage || (startTime >= low - 0.01 && endTime <= high + 0.01);
            });
            if (!base) return res.status(400).json({ error: "Нельзя добавить в таймлайн неизвестный исходный файл или выйти за границы выбранной сцены." });
            const sourceStartTime = Number(base.sourceStartTime ?? base.startTime);
            const sourceEndTime = Number(base.sourceEndTime ?? base.endTime);
            next.push({
                ...base,
                ...raw,
                filename,
                sourceStartTime,
                sourceEndTime,
                startTime: Number(startTime.toFixed(3)),
                endTime: Number(endTime.toFixed(3)),
                duration: Number((endTime - startTime).toFixed(3)),
                order: next.length + 1
            });
        }
        const totalDuration = next.reduce((sum, clip) => sum + clip.duration, 0);
        if (totalDuration > 120) return res.status(400).json({ error: "Общая длительность не должна превышать 2 минуты." });
        draft.clips = next;
        draft.subtitlesEnabled = req.body.subtitlesEnabled !== false;
        if (typeof req.body.musicFilename === "string") {
            const musicFilename = req.body.musicFilename.trim();
            if (musicFilename && (path.basename(musicFilename) !== musicFilename || getMediaType(musicFilename) !== "audio" || !fs.existsSync(path.join(filesDir, musicFilename)))) {
                return res.status(400).json({ error: "Выбранный аудиофайл не найден или не поддерживается." });
            }
            draft.musicFilename = musicFilename || null;
        }
        draft.totalDuration = Number(totalDuration.toFixed(2));
        fs.writeFileSync(draftPath, JSON.stringify(draft, null, 2), "utf8");
        const subtitleData = readSubtitles(projectPath);
        if (subtitleData) {
            fs.writeFileSync(path.join(projectPath, "analysis", "subtitles.srt"), buildTimelineSrt(subtitleData.words || [], draft.clips), "utf8");
        }
        res.json({ success: true, draft });
    } catch (error) {
        console.error("Ошибка сохранения таймлайна:", error);
        res.status(500).json({ error: error.message || "Не удалось сохранить монтажную последовательность." });
    }
});

// Автоматические субтитры из речи
app.post("/api/projects/:id/subtitles/transcribe", rejectWhileRendering, async (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const result = await transcribeProject(projectPath, req.params.id, { language: req.body?.language || "ru" });
        res.json({ success: true, subtitles: result });
    } catch (error) {
        console.error("Ошибка распознавания речи:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось создать субтитры" });
    }
});
app.get("/api/projects/:id/subtitles", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const result = readSubtitles(path.join(PROJECTS_DIR, req.params.id));
    if (!result) return res.status(404).json({ error: "Субтитры ещё не созданы" });
    res.json(result);
});
app.get("/api/projects/:id/subtitles.srt", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const filename = path.join(PROJECTS_DIR, req.params.id, "analysis", "subtitles.srt");
    if (!fs.existsSync(filename)) return res.status(404).json({ error: "Файл субтитров ещё не создан" });
    res.download(filename, "dazx-subtitles.srt");
});

app.get("/editor/:id", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).send("Некорректный ID проекта");
    res.sendFile(path.join(__dirname, "public", "editor.html"));
});

app.get("/project/:id", (req, res) => {
    if (!safeId(req.params.id)) {
        return res.status(400).send("Некорректный ID проекта");
    }
    res.sendFile(path.join(__dirname, "public", "project.html"));
});

// Настройки prompt-редактора
app.get("/api/projects/:id/editor", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
    const draftPath = path.join(projectPath, "analysis", "draft.json");
    if (!fs.existsSync(draftPath)) return res.status(409).json({ error: "Сначала подготовьте черновик видео." });
    res.json({ settings: readSettings(projectPath), draft: JSON.parse(fs.readFileSync(draftPath, "utf8")) });
});

app.post("/api/projects/:id/editor/command", rejectWhileRendering, async (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const current = readSettings(projectPath);
        const result = await interpretPrompt(req.body && req.body.prompt, current, STORAGE_DIR);
        res.json(result);
    } catch (error) {
        res.status(error.statusCode || 502).json({ error: error.message || "Не удалось обработать команду" });
    }
});

app.put("/api/projects/:id/editor", rejectWhileRendering, (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const settings = saveSettings(projectPath, normalizeSettings(req.body || {}));
        res.json({ success: true, settings });
    } catch (error) {
        res.status(500).json({ error: "Не удалось сохранить настройки редактора" });
    }
});

// Анализ материалов проекта: метаданные и кадры из каждого видео
app.post("/api/projects/:id/analyze", rejectWhileRendering, async (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const analysis = await analyzeProject(projectPath, req.params.id);
        res.json(analysis);
    } catch (error) {
        console.error("Ошибка анализа материалов:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось проанализировать материалы" });
    }
});

app.post("/api/projects/:id/ai-scenes", rejectWhileRendering, async (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const result = await analyzeProjectWithGroq(projectPath, req.params.id);
        res.json(result);
    } catch (error) {
        console.error("Ошибка ИИ-анализа сцен:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось выполнить ИИ-анализ" });
    }
});

app.post("/api/projects/:id/draft", rejectWhileRendering, (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const draft = buildDraft(projectPath, req.params.id);
        res.json(draft);
    } catch (error) {
        console.error("Ошибка создания черновика:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось создать черновик" });
    }
});

app.get("/api/projects/:id/draft", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const draftPath = path.join(PROJECTS_DIR, req.params.id, "analysis", "draft.json");
    if (!fs.existsSync(draftPath)) return res.status(404).json({ error: "Черновик ещё не создан" });
    res.sendFile(draftPath);
});

app.post("/api/projects/:id/render", (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });

        const active = renderJobs.get(req.params.id);
        if (active && active.status === "processing") {
            return res.status(202).json(active);
        }

        const draftPath = path.join(projectPath, "analysis", "draft.json");
        if (Array.isArray(req.body && req.body.clips)) {
            if (!fs.existsSync(draftPath)) return res.status(400).json({ error: "Черновик не найден. Подготовьте ролик ещё раз." });
            const savedDraft = JSON.parse(fs.readFileSync(draftPath, "utf8"));
            const allowed = new Map((savedDraft.clips || []).map(clip => [
                clip.filename + "|" + clip.startTime + "|" + clip.endTime,
                clip
            ]));
            if (req.body.clips.length > 30) return res.status(400).json({ error: "В одном ролике можно использовать не более 30 фрагментов." });
            const chosen = req.body.clips
                .map(clip => allowed.get(String(clip.filename) + "|" + Number(clip.startTime) + "|" + Number(clip.endTime)))
                .filter(Boolean);
            const unique = [];
            const seen = new Set();
            for (const clip of chosen) {
                const key = clip.filename + "|" + clip.startTime + "|" + clip.endTime;
                if (!seen.has(key)) {
                    seen.add(key);
                    unique.push(clip);
                }
            }
            if (!unique.length) return res.status(400).json({ error: "Оставьте хотя бы один фрагмент для видео." });
            const totalDuration = unique.reduce((sum, clip) => sum + Number(clip.endTime) - Number(clip.startTime), 0);
            if (totalDuration > 120) return res.status(400).json({ error: "Длительность ролика не должна превышать 2 минуты." });
            savedDraft.clips = unique.map((clip, index) => ({ ...clip, order: index + 1 }));
            savedDraft.totalDuration = Number(totalDuration.toFixed(2));
            const musicFilename = req.body.musicFilename ? String(req.body.musicFilename) : "";
            if (musicFilename) {
                if (path.basename(musicFilename) !== musicFilename ||
                    getMediaType(musicFilename) !== "audio" ||
                    !fs.existsSync(path.join(projectPath, "files", musicFilename))) {
                    return res.status(400).json({ error: "Выбранный аудиофайл не найден или не поддерживается." });
                }
                savedDraft.musicFilename = musicFilename;
            } else {
                savedDraft.musicFilename = null;
            }
            fs.writeFileSync(draftPath, JSON.stringify(savedDraft, null, 2), "utf8");
        }

        const statusPath = path.join(projectPath, "analysis", "render-status.json");
        const initial = {
            status: "processing",
            progress: 2,
            message: "Готовимся к монтажу…",
            projectId: req.params.id,
            startedAt: new Date().toISOString()
        };
        renderJobs.set(req.params.id, initial);
        fs.mkdirSync(path.dirname(statusPath), { recursive: true });
        fs.writeFileSync(statusPath, JSON.stringify(initial, null, 2), "utf8");
        res.status(202).json(initial);

        renderProject(projectPath, req.params.id, update => {
            const next = { ...initial, ...update, status: update.status === "completed" ? "completed" : "processing" };
            renderJobs.set(req.params.id, next);
            fs.writeFileSync(statusPath, JSON.stringify(next, null, 2), "utf8");
        }).then(async result => {
            const completed = {
                ...result,
                telegramStatus: telegramBot.configured ? "sending" : "not_configured",
                telegramMessage: telegramBot.configured
                    ? "Экспорт завершён. Отправляем файл в Telegram…"
                    : "Экспорт завершён. Telegram-бот не настроен."
            };
            renderJobs.set(req.params.id, completed);
            fs.writeFileSync(statusPath, JSON.stringify(completed, null, 2), "utf8");

            if (telegramBot.configured) {
                try {
                    const sent = await telegramBot.notifyRenderCompleted(req.params.id, result);
                    const finalStatus = {
                        ...completed,
                        telegramStatus: sent ? "sent" : "not_sent",
                        telegramMessage: sent
                            ? "Видео успешно отправлено в Telegram."
                            : "Видео не отправлено: проверьте TELEGRAM_CHAT_ID и лимит размера файла."
                    };
                    renderJobs.set(req.params.id, finalStatus);
                    fs.writeFileSync(statusPath, JSON.stringify(finalStatus, null, 2), "utf8");
                } catch (error) {
                    const failedStatus = {
                        ...completed,
                        telegramStatus: "error",
                        telegramMessage: "Не удалось отправить видео в Telegram: " + error.message
                    };
                    renderJobs.set(req.params.id, failedStatus);
                    fs.writeFileSync(statusPath, JSON.stringify(failedStatus, null, 2), "utf8");
                    console.error("[Telegram] Не удалось отправить готовый ролик:", error.message);
                }
            }
        }).catch(error => {
            const failed = {
                status: "error",
                progress: 0,
                message: error.message || "Не удалось собрать видео",
                projectId: req.params.id,
                updatedAt: new Date().toISOString()
            };
            renderJobs.set(req.params.id, failed);
            fs.writeFileSync(statusPath, JSON.stringify(failed, null, 2), "utf8");
            console.error("Ошибка сборки видео:", error);
        });
    } catch (error) {
        console.error("Ошибка запуска сборки:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось начать сборку видео" });
    }
});

app.get("/api/projects/:id/render-status", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    const statusPath = path.join(projectPath, "analysis", "render-status.json");
    const status = renderJobs.get(req.params.id);
    if (status) return res.json(status);
    if (!fs.existsSync(statusPath)) return res.status(404).json({ error: "Видео ещё не собиралось" });
    const saved = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    if (saved.status === "processing") {
        saved.status = "error";
        saved.progress = 0;
        saved.message = "Сборка прервалась после перезапуска приложения. Попробуйте ещё раз.";
        fs.writeFileSync(statusPath, JSON.stringify(saved, null, 2), "utf8");
    }
    res.json(saved);
});

app.get("/api/projects/:id/rendered", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const statusPath = path.join(PROJECTS_DIR, req.params.id, "analysis", "render-status.json");
    if (!fs.existsSync(statusPath)) return res.status(404).json({ error: "Готовое видео не найдено" });
    const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    if (status.status !== "completed" || !status.filename || path.basename(status.filename) !== status.filename) {
        return res.status(404).json({ error: "Готовое видео пока недоступно" });
    }
    const outputPath = path.join(PROJECTS_DIR, req.params.id, "renders", status.filename);
    if (!fs.existsSync(outputPath)) return res.status(404).json({ error: "Файл видео не найден" });
    res.sendFile(outputPath, { headers: { "Content-Disposition": "inline" } });
});

app.get("/api/projects/:id/ai-scenes", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const resultPath = path.join(PROJECTS_DIR, req.params.id, "analysis", "ai-scenes.json");
    if (!fs.existsSync(resultPath)) return res.status(404).json({ error: "ИИ-анализ ещё не выполнен" });
    res.sendFile(resultPath);
});

app.get("/api/projects/:id/analysis", (req, res) => {
    if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
    const analysisPath = path.join(PROJECTS_DIR, req.params.id, "analysis", "analysis.json");
    if (!fs.existsSync(analysisPath)) return res.status(404).json({ error: "Анализ ещё не выполнен" });
    res.sendFile(analysisPath);
});

app.get("/api/projects/:id/analysis/frames/:fileKey/:filename", (req, res) => {
    if (!safeId(req.params.id) || !/^[a-f0-9]{20}$/.test(req.params.fileKey) || !/^frame-\d{6}\.jpg$/.test(req.params.filename)) {
        return res.status(400).json({ error: "Некорректный адрес кадра" });
    }
    const framePath = path.join(PROJECTS_DIR, req.params.id, "analysis", req.params.fileKey, req.params.filename);
    if (!fs.existsSync(framePath) || !fs.statSync(framePath).isFile()) return res.status(404).json({ error: "Кадр не найден" });
    res.sendFile(framePath);
});

const PORT = process.env.PORT || 3001;

app.listen(PORT, "127.0.0.1", () => {
    console.log("--------------------------------");
    console.log("DAZX VIDEO FACTORY");
    console.log("--------------------------------");
    console.log(`Server: http://127.0.0.1:${PORT}`);
    console.log("Status: ONLINE");
});
