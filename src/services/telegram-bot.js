const fs = require("fs");
const path = require("path");
const axios = require("axios");

const TELEGRAM_API = "https://api.telegram.org";
const PROJECT_ID_PATTERN = /^[a-f0-9-]{36}$/i;
const MAX_VIDEO_BYTES = 49 * 1024 * 1024;
const SPINNER = ["◜", "◝", "◞", "◟", "◠", "◡", "◦", "●"];
const BAR_SIZE = 12;

let bot = null;

function parseAllowedChatIds(value = process.env.TELEGRAM_CHAT_ID || "") {
    return new Set(String(value).split(",").map(item => item.trim()).filter(Boolean));
}

function isValidProjectId(value) {
    return PROJECT_ID_PATTERN.test(String(value || ""));
}

function reviewFile(projectPath) {
    return path.join(projectPath, "analysis", "telegram-review.json");
}

function readReview(projectPath) {
    const filename = reviewFile(projectPath);
    if (!fs.existsSync(filename)) {
        return { status: "pending", updatedAt: null, revisionNote: null, history: [] };
    }
    try {
        const value = JSON.parse(fs.readFileSync(filename, "utf8"));
        return {
            status: String(value.status || "pending"),
            updatedAt: value.updatedAt || null,
            revisionNote: value.revisionNote || null,
            history: Array.isArray(value.history) ? value.history : []
        };
    } catch (_) {
        return { status: "pending", updatedAt: null, revisionNote: null, history: [] };
    }
}

function writeReview(projectPath, review) {
    const filename = reviewFile(projectPath);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, JSON.stringify(review, null, 2), "utf8");
}

function readProject(projectPath) {
    const filename = path.join(projectPath, "project.json");
    if (!fs.existsSync(filename)) return null;
    try {
        return JSON.parse(fs.readFileSync(filename, "utf8"));
    } catch (_) {
        return null;
    }
}

function updateProjectStatus(projectPath, patch) {
    const filename = path.join(projectPath, "project.json");
    const project = readProject(projectPath);
    if (!project) return null;
    const updated = { ...project, ...patch };
    fs.writeFileSync(filename, JSON.stringify(updated, null, 2), "utf8");
    return updated;
}

function formatBytes(bytes) {
    if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return "размер неизвестен";
    const mb = Number(bytes) / (1024 * 1024);
    return mb >= 1024 ? (mb / 1024).toFixed(2) + " ГБ" : mb.toFixed(1) + " МБ";
}

function progressBar(value, size = BAR_SIZE, frame = 0) {
    const progress = Math.max(0, Math.min(100, Number(value) || 0));
    const filled = Math.round(progress / 100 * size);
    const cells = Array.from({ length: size }, (_, index) => index < filled ? "▓" : "░");
    if (filled < size && progress > 0) cells[Math.min(size - 1, filled)] = ["◆", "◇", "◈", "◇"][frame % 4];
    return cells.join("");
}

function statusLabel(project, reviewStatus) {
    if (reviewStatus === "approved" || project.status === "approved") return "Одобрен";
    if (reviewStatus === "revision_requested" || project.status === "revision_requested") return "Нужны правки";
    if (reviewStatus === "rejected" || project.status === "rejected") return "Отклонён";
    if (project.status === "rendered" || project.status === "completed") return "Готов к проверке";
    if (project.status === "created") return "Создан";
    if (project.status === "processing") return "В работе";
    return String(project.status || "В работе");
}

function createReviewKeyboard(projectId) {
    return {
        inline_keyboard: [
            [
                { text: "✓ Одобрить", callback_data: "review:approve:" + projectId },
                { text: "↻ Нужны правки", callback_data: "review:revise:" + projectId }
            ],
            [{ text: "✕ Отклонить", callback_data: "review:reject:" + projectId }]
        ]
    };
}

function createMainKeyboard() {
    return {
        inline_keyboard: [
            [{ text: "🎬 Создать ролик", callback_data: "panel:create" }],
            [
                { text: "📁 Проекты", callback_data: "panel:projects" },
                { text: "🎨 Стили", callback_data: "panel:styles" }
            ],
            [
                { text: "🗂 Материалы", callback_data: "panel:materials" },
                { text: "🔊 Звук", callback_data: "panel:audio" }
            ],
            [{ text: "⚙️ Состояние и лимиты Groq", callback_data: "panel:status" }],
            [{ text: "ℹ️ Помощь", callback_data: "panel:help" }]
        ]
    };
}

function createBackKeyboard() {
    return { inline_keyboard: [[{ text: "← В панель управления", callback_data: "panel:home" }]] };
}

function createTelegramBot(options = {}) {
    const token = options.token !== undefined
        ? String(options.token || "").trim()
        : String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
    const projectsDir = options.projectsDir;
    const allowedChatIds = options.allowedChatIds || parseAllowedChatIds();
    const logger = options.logger || console;
    const getWorkspaceStyles = options.getWorkspaceStyles;
    const getWorkspaceOverview = options.getWorkspaceOverview;
    const getTemplates = options.getTemplates;
    const getGroqUsage = options.getGroqUsage;
    const uploadWorkspaceMedia = options.uploadWorkspaceMedia;
    const createWorkspaceProject = options.createWorkspaceProject;
    const runAutomaticWorkflow = options.runAutomaticWorkflow;
    const learnFromRevision = options.learnFromRevision;
    const prepareRevision = options.prepareRevision;
    const applyRevision = options.applyRevision;
    const onTelegramDelivery = options.onTelegramDelivery;
    let stopped = false;
    let offset = 0;
    let pollingPromise = null;
    const awaitingRevision = new Map();
    const activeWorkflows = new Set();
    const pendingMusicChoices = new Map();
    const workflowMessages = new Map();
    const renderStatusMessages = new Map();

    if (!token) return { configured: false, stop() {} };
    if (!projectsDir) throw new Error("Для Telegram-бота не указан путь к папке проектов.");

    const api = axios.create({ baseURL: TELEGRAM_API + "/bot" + token, timeout: 35000 });

    async function call(method, payload = {}) {
        const response = await api.post("/" + method, payload);
        if (!response.data || !response.data.ok) {
            throw new Error(response.data && response.data.description || "Telegram API error: " + method);
        }
        return response.data.result;
    }

    async function sendMessage(chatId, text, extra = {}) {
        return call("sendMessage", {
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
            ...extra
        });
    }

    async function editMessage(chatId, messageId, text, replyMarkup) {
        const payload = {
            chat_id: chatId,
            message_id: messageId,
            text,
            disable_web_page_preview: true
        };
        if (replyMarkup) payload.reply_markup = replyMarkup;
        try {
            return await call("editMessageText", payload);
        } catch (error) {
            if (String(error.message).includes("message is not modified")) return null;
            throw error;
        }
    }

    async function answerCallback(query, text = "") {
        try {
            await call("answerCallbackQuery", {
                callback_query_id: query.id,
                ...(text ? { text } : {})
            });
        } catch (error) {
            logger.error("[Telegram] Не удалось ответить на нажатие:", error.message);
        }
    }

    function isAuthorized(chatId) {
        return allowedChatIds.has(String(chatId));
    }

    function listProjects(limit = 8) {
        if (!fs.existsSync(projectsDir)) return [];
        return fs.readdirSync(projectsDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && isValidProjectId(entry.name))
            .map(entry => {
                const folder = path.join(projectsDir, entry.name);
                const project = readProject(folder);
                if (!project) return null;
                return { ...project, reviewStatus: readReview(folder).status };
            })
            .filter(Boolean)
            .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
            .slice(0, limit);
    }

    async function showSetupInstructions(chatId) {
        await sendMessage(chatId,
            "Этот чат ещё не подключён к управлению.\n\n" +
            "Ваш chat_id: " + chatId + "\n\n" +
            "Добавьте его в локальный файл .env:\nTELEGRAM_CHAT_ID=" + chatId +
            "\n\nЗатем перезапустите приложение и отправьте /start ещё раз. Токен бота никому не пересылайте."
        );
    }

    async function showHome(chatId, messageId) {
        let overview = null;
        if (typeof getWorkspaceOverview === "function") {
            try { overview = await getWorkspaceOverview(); } catch (_) {}
        }
        const counts = overview && overview.counts ? overview.counts : {};
        let quotaLine = "";
        if (typeof getGroqUsage === "function") {
            try {
                const quota = await getGroqUsage();
                if (quota && quota.available && quota.requestsRemainingToday !== null) {
                    quotaLine = "\n\nGroq: осталось запросов сегодня — " + quota.requestsRemainingToday +
                        (quota.requestsLimitToday ? " из " + quota.requestsLimitToday : "");
                }
            } catch (_) {}
        }
        const text = "✦ ВИДЕОСТУДИЯ\n" +
            "━━━━━━━━━━━━━━━━━━\n" +
            "Всё готово к работе. Что будем создавать?\n\n" +
            "▰ Материалы: " + (counts.materials ?? "—") + "\n" +
            "▰ Стили: " + (counts.styles ?? "—") + "\n" +
            "▰ Проекты: " + (counts.projects ?? listProjects(50).length) + quotaLine + "\n\n" +
            "Выберите действие ниже.";
        if (messageId) await editMessage(chatId, messageId, text, createMainKeyboard());
        else await sendMessage(chatId, text, { reply_markup: createMainKeyboard() });
    }

    async function showHelp(chatId, messageId) {
        const text = "ℹ️ КАК ПОЛЬЗОВАТЬСЯ\n\n" +
            "1. Отправьте видео, фото или аудио прямо в чат — я сохраню их в Materials.\n" +
            "2. При желании загрузите примеры монтажа в Training и сохраните стиль.\n" +
            "3. Нажмите «Создать ролик» и выберите стиль.\n" +
            "4. Дождитесь готового видео прямо здесь.\n" +
            "5. Одобрите результат или отправьте комментарий с правками.\n\n" +
            "В правках можно попросить убрать шум, выровнять громкость, улучшить голос, приглушить музыку под речью, добавить плавное начало/затухание, поменять порядок или обрезать фрагменты.\n\n" +
            "Команды: /start — панель, /projects — проекты, /audio — отчёт по звуку, /status — состояние и лимиты Groq, /help — помощь.";
        if (messageId) await editMessage(chatId, messageId, text, createBackKeyboard());
        else await sendMessage(chatId, text, { reply_markup: createBackKeyboard() });
    }

    async function showProjects(chatId, messageId) {
        const projects = listProjects(8);
        if (!projects.length) {
            const text = "📁 ПРОЕКТЫ\n\nПока проектов нет. Добавьте исходники и создайте первый ролик.";
            if (messageId) await editMessage(chatId, messageId, text, createBackKeyboard());
            else await sendMessage(chatId, text, { reply_markup: createBackKeyboard() });
            return;
        }

        const rows = projects.map((project, index) => [{
            text: (index + 1) + ". " + String(project.name || "Без названия").slice(0, 34) +
                " · " + statusLabel(project, project.reviewStatus),
            callback_data: "panel:project:" + project.id
        }]);
        rows.push([{ text: "← В панель управления", callback_data: "panel:home" }]);
        const text = "📁 ПОСЛЕДНИЕ ПРОЕКТЫ\n\nВыберите проект, чтобы посмотреть детали и статус.";
        if (messageId) await editMessage(chatId, messageId, text, { inline_keyboard: rows });
        else await sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
    }

    async function showProject(chatId, projectId, messageId) {
        if (!isValidProjectId(projectId)) return;
        const folder = path.join(projectsDir, projectId);
        const project = readProject(folder);
        if (!project) {
            await sendMessage(chatId, "Проект не найден.");
            return;
        }
        const review = readReview(folder);
        const renderPath = path.join(folder, "analysis", "render-status.json");
        let render = null;
        try { render = JSON.parse(fs.readFileSync(renderPath, "utf8")); } catch (_) {}
        const text = "🎞 " + String(project.name || "Без названия") + "\n\n" +
            "Статус: " + statusLabel(project, review.status) + "\n" +
            "Стиль: " + String(project.styleName || "Стандартный") + "\n" +
            "Создан: " + (project.createdAt ? new Date(project.createdAt).toLocaleString("ru-RU") : "—") +
            (render && Number.isFinite(Number(render.progress)) ? "\nПрогресс: " + Math.round(Number(render.progress)) + "%" : "") +
            (review.revisionNote ? "\n\nПоследний комментарий:\n" + String(review.revisionNote).slice(0, 700) : "");
        const keyboard = [];
        if (review.status === "pending" && (project.status === "rendered" || (render && render.status === "completed"))) {
            keyboard.push([
                { text: "✓ Одобрить", callback_data: "review:approve:" + projectId },
                { text: "↻ На доработку", callback_data: "review:revise:" + projectId }
            ]);
            keyboard.push([{ text: "✕ Отклонить", callback_data: "review:reject:" + projectId }]);
        }
        keyboard.push([{ text: "← К проектам", callback_data: "panel:projects" }]);
        keyboard.push([{ text: "⌂ Панель управления", callback_data: "panel:home" }]);
        if (messageId) await editMessage(chatId, messageId, text, { inline_keyboard: keyboard });
        else await sendMessage(chatId, text, { reply_markup: { inline_keyboard: keyboard } });
    }

    async function showStyles(chatId, messageId) {
        const styles = typeof getWorkspaceStyles === "function" ? await getWorkspaceStyles() : [];
        const rows = (styles || []).slice(0, 10).map(style => [{
            text: "🎨 " + String(style.name || "Без названия").slice(0, 48),
            callback_data: "panel:style:" + style.id
        }]);
        rows.push([{ text: "← В панель управления", callback_data: "panel:home" }]);
        const text = "🎨 СТИЛИ МОНТАЖА\n\n" +
            (styles.length
                ? "Сохранено стилей: " + styles.length + ". Выберите стиль, чтобы посмотреть описание или сразу создать ролик."
                : "Сохранённых стилей пока нет. Загрузите пример готового видео и скриншоты в Training, затем запустите анализ на странице рабочего пространства.");
        if (messageId) await editMessage(chatId, messageId, text, { inline_keyboard: rows });
        else await sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
    }

    async function showStyle(chatId, styleId, messageId) {
        if (!/^[a-f0-9-]{36}$/i.test(styleId)) return;
        const styles = typeof getWorkspaceStyles === "function" ? await getWorkspaceStyles() : [];
        const style = (styles || []).find(item => item.id === styleId);
        if (!style) {
            await sendMessage(chatId, "Этот стиль не найден. Обновите список стилей.");
            return;
        }
        const analysis = style.analysis || {};
        const details = [
            "🎨 " + String(style.name || "Без названия"),
            "",
            String(style.description || "Описание не добавлено."),
            "",
            "Правила монтажа: " + (style.editingRules ? "сохранены" : "не заданы"),
            "Темп: " + String(analysis.pace || "не определён"),
            "Средняя длина кадра: " + (analysis.averageShotSeconds ? analysis.averageShotSeconds + " сек." : "авто"),
            "Обратная связь: " + (Array.isArray(style.feedback) ? style.feedback.length : 0) + " заметок"
        ].join("\n");
        const keyboard = {
            inline_keyboard: [
                [{ text: "▶ Создать ролик в этом стиле", callback_data: "workflow:run:" + style.id }],
                [{ text: "← К списку стилей", callback_data: "panel:styles" }],
                [{ text: "⌂ Панель управления", callback_data: "panel:home" }]
            ]
        };
        if (messageId) await editMessage(chatId, messageId, details, keyboard);
        else await sendMessage(chatId, details, { reply_markup: keyboard });
    }

    async function showMaterials(chatId, messageId) {
        let workspace = null;
        if (typeof getWorkspaceOverview === "function") {
            workspace = await getWorkspaceOverview();
        } else if (typeof getWorkspaceStyles === "function") {
            workspace = { styles: await getWorkspaceStyles() };
        }
        const counts = workspace && workspace.counts ? workspace.counts : {};
        const materials = workspace && Array.isArray(workspace.materials) ? workspace.materials : [];
        const training = workspace && Array.isArray(workspace.training) ? workspace.training : [];
        const recent = materials.slice(0, 6).map(item => "• " + String(item.name || "Файл") + " — " + formatBytes(item.size));
        const text = "🗂 МАТЕРИАЛЫ\n\n" +
            "Исходники: " + (counts.materials ?? materials.length) + "\n" +
            "Примеры для обучения стилю: " + (counts.training ?? training.length) + "\n" +
            "Сохранённые стили: " + (counts.styles ?? (workspace && workspace.styles ? workspace.styles.length : 0)) + "\n" +
            "Проекты: " + (counts.projects ?? "—") + "\n\n" +
            (recent.length ? "Последние добавленные файлы:\n" + recent.join("\n") : "Папка Materials пока пуста.") +
            "\n\nОтправьте видео, фото или аудио прямо в этот чат для загрузки в Materials. Примеры монтажа и скриншоты для Training добавляются через веб-интерфейс.";
        if (messageId) await editMessage(chatId, messageId, text, createBackKeyboard());
        else await sendMessage(chatId, text, { reply_markup: createBackKeyboard() });
    }

    async function showStatus(chatId, messageId) {
        const styles = typeof getWorkspaceStyles === "function" ? await getWorkspaceStyles() : [];
        const projects = listProjects(50);
        const active = projects.filter(project => !["approved", "rejected"].includes(project.reviewStatus) &&
            ["created", "processing", "rendered", "revision_requested"].includes(project.status));
        let quotaText = "\n\nGroq: снимок лимитов ещё не сохранён.";
        if (typeof getGroqUsage === "function") {
            try {
                const quota = await getGroqUsage();
                if (quota && !quota.available) {
                    quotaText = "\n\nGroq: " + String(quota.message || "Данные появятся после первого обращения к API.");
                }
                if (quota && quota.available) {
                    const modelLines = Object.entries(quota.models || {}).map(([model, item]) =>
                        "• " + model + ": запросы сегодня " + (item.requestsRemainingToday ?? "—") +
                        (item.requestsLimitToday ? "/" + item.requestsLimitToday : "") +
                        ", токены/мин " + (item.tokensRemainingThisMinute ?? "—") +
                        (item.tokensLimitThisMinute ? "/" + item.tokensLimitThisMinute : "")
                    ).join("\n");
                    quotaText = "\n\nЛИМИТЫ GROQ ПО МОДЕЛЯМ\n" +
                        (modelLines || "Нет данных по моделям.") + "\n" +
                        "Обновлено: " + (quota.updatedAt ? new Date(quota.updatedAt).toLocaleTimeString("ru-RU") : "—") +
                        (quota.isStale ? " (данные устарели)" : "") + "\n" +
                        "Токенов обработано приложением сегодня: " + Number(quota.daily?.tokensObserved || 0) + " (не общий лимит аккаунта).\n" +
                        "Дневной остаток токенов и лимит аудиосекунд не приходят в стандартных заголовках API. Точные значения — в Groq Console → Limits.";
                }
            } catch (_) {}
        }
        const text = "⚙️ СОСТОЯНИЕ СИСТЕМЫ\n\n" +
            "Telegram: подключён\n" +
            "Рабочее пространство: доступно\n" +
            "Сохранённые стили: " + styles.length + "\n" +
            "Всего проектов: " + projects.length + "\n" +
            "Требуют внимания: " + active.length + "\n" +
            "ИИ-анализ: " + (process.env.GROQ_API_KEY ? "подключён" : "локальный режим") +
            quotaText + "\n\n" +
            "Звуковой анализ и обработка выполняются локально через FFmpeg.";
        if (messageId) await editMessage(chatId, messageId, text, createBackKeyboard());
        else await sendMessage(chatId, text, { reply_markup: createBackKeyboard() });
    }

    async function showAudio(chatId, messageId) {
        const projects = listProjects(30);
        let report = null;
        let selectedProject = null;
        for (const project of projects) {
            const folder = path.join(projectsDir, project.id);
            try {
                report = JSON.parse(fs.readFileSync(path.join(folder, "analysis", "audio-analysis.json"), "utf8"));
                selectedProject = project;
                break;
            } catch (_) {}
        }
        let text = "🔊 ЗВУКОВАЯ СИСТЕМА\n\n";
        if (!report) {
            text += "Пока нет отчёта анализа звука. Он появится после запуска следующего монтажа.\n\n" +
                "Система проверяет дорожки, уровни громкости и длинные участки тишины локально, без расхода лимитов Groq.";
        } else {
            const summary = report.summary || {};
            text += "Последний анализ: " + String(selectedProject.name || "Проект") + "\n" +
                "Аудиодорожек: " + (summary.audioTracks || 0) + "\n" +
                "Дорожек с длинной тишиной: " + (summary.tracksWithLongSilence || 0) + "\n" +
                "Найдено участков тишины: " + (summary.totalSilenceSegments || 0) + "\n\n";
            for (const item of (report.files || []).filter(file => file.status === "analyzed").slice(0, 5)) {
                text += "• " + String(item.filename).slice(0, 32) +
                    (item.meanVolumeDb !== null ? " · средний уровень " + item.meanVolumeDb + " dB" : "") +
                    (item.longSilences ? " · тишина: " + item.longSilences : "") + "\n";
            }
        }
        const keyboardRows = [];
        if (selectedProject && ["rendered", "approved", "revision_requested"].includes(selectedProject.status)) {
            keyboardRows.push([{ text: "✦ Настроить звук этого ролика", callback_data: "review:revise:" + selectedProject.id }]);
        }
        keyboardRows.push([{ text: "🎬 Создать ролик", callback_data: "panel:create" }]);
        keyboardRows.push([{ text: "← В панель управления", callback_data: "panel:home" }]);
        const keyboard = { inline_keyboard: keyboardRows };
        if (messageId) await editMessage(chatId, messageId, text, keyboard);
        else await sendMessage(chatId, text, { reply_markup: keyboard });
    }

    async function showStylePicker(chatId, messageId) {
        const styles = typeof getWorkspaceStyles === "function" ? await getWorkspaceStyles() : [];
        const templates = typeof getTemplates === "function" ? await getTemplates() : [];
        const rows = (templates || []).slice(0, 8).map(template => [{
            text: "🎬 " + String(template.name || "Шаблон").slice(0, 42),
            callback_data: "workflow:run:template:" + template.id
        }]);
        (styles || []).slice(0, 8).forEach(style => rows.push([{
            text: "✦ " + String(style.name || "Мой стиль").slice(0, 42),
            callback_data: "workflow:run:" + style.id
        }]));
        if (!rows.length) rows.push([{ text: "✨ Стандартный стиль", callback_data: "workflow:run:default" }]);
        rows.push([{ text: "← Назад", callback_data: "panel:home" }]);
        const templateDescriptions = (templates || []).slice(0, 4).map(template =>
            "• " + template.name + " — " + (template.description || "Сохранённый монтажный профиль") +
            " (" + (template.montage?.averageShotSeconds || 4) + " сек./план)"
        ).join("\n");
        const text = "🎬 ВЫБОР МОНТАЖА\n\n" +
            "Выберите готовый шаблон. Он меняет не только оформление, но и темп, длину планов, переходы и обработку звука.\n\n" +
            templateDescriptions + "\n\n" +
            "Ниже также доступны ваши сохранённые стили. Исходники будут взяты из Materials.";
        if (messageId) await editMessage(chatId, messageId, text, { inline_keyboard: rows });
        else await sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
    }

    function workflowText(state) {
        const frame = SPINNER[state.frame % SPINNER.length];
        const percent = Number.isFinite(Number(state.progress)) ? Math.max(0, Math.min(100, Number(state.progress))) : null;
        const stage = String(state.stage || "Подготавливаю материалы…");
        const percentLine = percent === null ? "" :
            "\n\n" + progressBar(percent, BAR_SIZE, state.frame) + "  " + Math.round(percent) + "%";
        return frame + " СОБИРАЮ ВАШ РОЛИК\n" +
            "━━━━━━━━━━━━━━━━━━\n" +
            stage + percentLine +
            "\n\n✦ Анализ  ·  Монтаж  ·  Экспорт" +
            "\n\nОставьте чат открытым или занимайтесь своими делами — я пришлю результат сюда.";
    }

    async function updateWorkflowMessage(chatId, projectId, stage, progress) {
        let state = workflowMessages.get(projectId);
        if (!state) {
            const initial = { stage, progress, frame: 0 };
            const message = await sendMessage(chatId, workflowText(initial));
            state = { chatId: String(chatId), messageId: message.message_id, ...initial };
            workflowMessages.set(projectId, state);
            state.timer = setInterval(() => {
                if (stopped || state.finished) return;
                state.frame = (state.frame + 1) % SPINNER.length;
                editMessage(state.chatId, state.messageId, workflowText(state)).catch(error =>
                    logger.error("[Telegram] Не удалось обновить анимацию:", error.message)
                );
            }, 1300);
            if (typeof state.timer.unref === "function") state.timer.unref();
            return;
        }
        state.stage = stage;
        if (progress !== undefined) state.progress = progress;
        state.frame = (state.frame + 1) % SPINNER.length;
        await editMessage(state.chatId, state.messageId, workflowText(state));
    }

    function finishWorkflowMessage(projectId, stage, success = true) {
        const state = workflowMessages.get(projectId);
        if (!state) return;
        state.finished = true;
        if (state.timer) clearInterval(state.timer);
        const text = (success ? "✓ РОЛИК ГОТОВ" : "⚠ НЕ УДАЛОСЬ СОЗДАТЬ РОЛИК") +
            "\n\n" + String(stage || (success ? "Готовый файл отправлен в чат." : "Проверьте настройки и попробуйте ещё раз."));
        editMessage(state.chatId, state.messageId, text).catch(error =>
            logger.error("[Telegram] Не удалось завершить сообщение:", error.message)
        );
    }

    async function showMusicPicker(chatId, styleId, messageId) {
        const overview = typeof getWorkspaceOverview === "function" ? await getWorkspaceOverview() : null;
        const materials = overview && Array.isArray(overview.materials) ? overview.materials : [];
        const musicFiles = materials.filter(item => [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus"].includes(path.extname(item.name || "").toLowerCase())).slice(0, 10);
        pendingMusicChoices.set(String(chatId), { styleId, musicFiles });
        const rows = musicFiles.map((file, index) => [{
            text: "🎵 " + String(file.name || "Аудиофайл").slice(0, 42),
            callback_data: "workflow:music:" + index
        }]);
        rows.unshift([{ text: "Без фоновой музыки", callback_data: "workflow:music:none" }]);
        rows.push([{ text: "← Назад к шаблонам", callback_data: "panel:create" }]);
        const text = "🎧 ФОНОВАЯ МУЗЫКА\n\n" +
            (musicFiles.length
                ? "Выберите аудиофайл из Materials или продолжите без музыки. Громкость будет настроена выбранным шаблоном."
                : "В Materials пока нет аудиофайлов. Можно продолжить без фоновой музыки или сначала отправить аудио в чат.");
        if (messageId) await editMessage(chatId, messageId, text, { inline_keyboard: rows });
        else await sendMessage(chatId, text, { reply_markup: { inline_keyboard: rows } });
    }

    async function startAutomaticWorkflow(chatId, styleId, musicFilename = null) {
        if (activeWorkflows.has(String(chatId))) {
            await sendMessage(chatId, "У вас уже выполняется монтаж. Дождитесь результата — я обновляю статус автоматически.");
            return;
        }
        if (typeof createWorkspaceProject !== "function" || typeof runAutomaticWorkflow !== "function") {
            await sendMessage(chatId, "Автоматическое создание ролика пока недоступно. Проверьте настройки приложения.");
            return;
        }
        activeWorkflows.add(String(chatId));
        let projectId = null;
        try {
            const project = await createWorkspaceProject(styleId === "default" ? null : styleId, musicFilename);
            projectId = project.id;
            await updateWorkflowMessage(chatId, projectId, "Проект создан. Проверяю исходники…", 2);
            const result = await runAutomaticWorkflow(projectId, (stage, progress) =>
                updateWorkflowMessage(chatId, projectId, stage, progress)
            );
            await updateWorkflowMessage(chatId, projectId, "Монтаж завершён. Отправляю видео в чат…", 100);
            const sent = await notifyRenderCompleted(projectId, result);
            if (typeof onTelegramDelivery === "function") await onTelegramDelivery(projectId, sent);
            finishWorkflowMessage(projectId, sent
                ? "Готовый ролик отправлен ниже. Проверьте его и выберите действие."
                : "Рендер завершён, но отправить видео не удалось. Проверьте размер файла и настройки Telegram.", sent);
        } catch (error) {
            logger.error("[Telegram] Ошибка автоматического монтажа:", error.message);
            if (projectId && typeof onTelegramDelivery === "function") {
                try { await onTelegramDelivery(projectId, false, error.message); } catch (_) {}
            }
            if (projectId) finishWorkflowMessage(projectId, String(error.message || "Неизвестная ошибка"), false);
            else await sendMessage(chatId, "Не удалось начать монтаж: " + String(error.message || "Проверьте исходники в Materials."));
        } finally {
            activeWorkflows.delete(String(chatId));
        }
    }

    async function sendHelp(chatId) {
        await showHelp(chatId);
    }

    async function handleRevisionText(chatId, text) {
        const projectId = awaitingRevision.get(String(chatId));
        if (!projectId) return false;
        awaitingRevision.delete(String(chatId));
        if (!isValidProjectId(projectId)) {
            await sendMessage(chatId, "Не удалось определить проект. Откройте список проектов и повторите действие.");
            return true;
        }
        const projectPath = path.join(projectsDir, projectId);
        const project = readProject(projectPath);
        if (!project) {
            await sendMessage(chatId, "Проект не найден. Откройте список проектов.");
            return true;
        }
        const review = readReview(projectPath);
        const note = text.slice(0, 1500);
        review.status = "revision_requested";
        review.revisionNote = note;
        review.updatedAt = new Date().toISOString();
        review.history.push({ action: "revision_requested", note, at: review.updatedAt, chatId: String(chatId) });
        writeReview(projectPath, review);
        updateProjectStatus(projectPath, { status: "revision_requested", revisionRequestedAt: review.updatedAt });
        const styleFeedbackSaved = typeof learnFromRevision === "function"
            ? await learnFromRevision(project, note)
            : false;
        if (typeof prepareRevision !== "function") {
            await sendMessage(chatId, "Комментарий сохранён, но ИИ-редактор не подключён. Проверьте настройки сервера.");
            return true;
        }
        const thinking = await sendMessage(chatId, "✦ ИЗУЧАЮ ВАШУ ПРАВКУ\n\n" +
            "«" + note.slice(0, 900) + "»\n\n" +
            "Проверяю, какие изменения могу внести в текущий монтаж…");
        try {
            const proposal = await prepareRevision(projectId, note);
            const changes = Array.isArray(proposal.changes) && proposal.changes.length
                ? proposal.changes.map(item => "• " + item).join("\n")
                : "• Настройки не изменены";
            const limitations = proposal.limitations
                ? "\n\n⚠️ Что пока недоступно:\n" + proposal.limitations
                : "";
            const response = "✦ ОТВЕТ ИИ-РЕДАКТОРА\n" +
                "━━━━━━━━━━━━━━━━━━\n" +
                String(proposal.explanation || "Подготовил вариант изменений.") +
                "\n\nЧто будет изменено:\n" + changes +
                limitations +
                "\n\n" + (styleFeedbackSaved
                    ? "Правка также сохранена как пожелание для будущих роликов.\n"
                    : "") +
                "Проверьте план. Видео будет пересобрано только после вашего подтверждения.";
            await editMessage(chatId, thinking.message_id, response, {
                inline_keyboard: [
                    [{ text: "✦ Отправить отредактированный вариант", callback_data: "revision:apply:" + projectId }],
                    [{ text: "↻ Уточнить правку", callback_data: "review:revise:" + projectId }],
                    [{ text: "✕ Не применять", callback_data: "revision:cancel:" + projectId }]
                ]
            });
        } catch (error) {
            const reason = String(error.message || "Не удалось подготовить изменения.");
            await editMessage(chatId, thinking.message_id,
                "⚠️ НЕ УДАЛОСЬ ПОДГОТОВИТЬ ПРАВКУ\n\n" + reason +
                "\n\nЭто не значит, что запрос плохой: возможно, функция ещё не поддерживается или ИИ временно недоступен. Попробуйте уточнить пожелание.",
                { inline_keyboard: [[{ text: "↻ Написать другую правку", callback_data: "review:revise:" + projectId }]] });
        }
        return true;
    }

    function getTelegramMedia(message) {
        if (message.document) return { fileId: message.document.file_id, name: message.document.file_name || "document", size: message.document.file_size };
        if (message.video) return { fileId: message.video.file_id, name: message.video.file_name || "video.mp4", size: message.video.file_size };
        if (message.audio) return { fileId: message.audio.file_id, name: message.audio.file_name || "audio.mp3", size: message.audio.file_size };
        if (message.voice) return { fileId: message.voice.file_id, name: "voice.ogg", size: message.voice.file_size };
        if (message.video_note) return { fileId: message.video_note.file_id, name: "video-note.mp4", size: message.video_note.file_size };
        if (message.animation) return { fileId: message.animation.file_id, name: message.animation.file_name || "animation.mp4", size: message.animation.file_size };
        if (Array.isArray(message.photo) && message.photo.length) {
            const photo = message.photo[message.photo.length - 1];
            return { fileId: photo.file_id, name: "photo.jpg", size: photo.file_size };
        }
        return null;
    }

    async function handleMediaUpload(message) {
        if (typeof uploadWorkspaceMedia !== "function") {
            await sendMessage(message.chat.id, "Загрузка материалов через Telegram пока недоступна.");
            return;
        }
        const media = getTelegramMedia(message);
        if (!media || !media.fileId) return;
        if (Number(media.size) > 20 * 1024 * 1024) {
            await sendMessage(message.chat.id, "Файл больше 20 МБ. Для такого материала используйте веб-интерфейс рабочего пространства.");
            return;
        }
        const notice = await sendMessage(message.chat.id, "◜ ДОБАВЛЯЮ В MATERIALS\n\nЗагружаю файл из Telegram…");
        try {
            const info = await call("getFile", { file_id: media.fileId });
            if (!info || !info.file_path) throw new Error("Telegram не вернул путь к файлу.");
            const response = await fetch(TELEGRAM_API + "/file/bot" + token + "/" + info.file_path, {
                signal: AbortSignal.timeout(60000)
            });
            if (!response.ok) throw new Error("Не удалось скачать файл из Telegram (HTTP " + response.status + ").");
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > 20 * 1024 * 1024) throw new Error("Файл превышает лимит загрузки через Telegram — 20 МБ.");
            const saved = await uploadWorkspaceMedia(bytes, media.name);
            await editMessage(message.chat.id, notice.message_id,
                "✓ МАТЕРИАЛ ДОБАВЛЕН\n\n" + String(saved.name || media.name) +
                "\nРазмер: " + formatBytes(saved.size || bytes.length) +
                "\n\nФайл сохранён в Materials и попадёт в следующий монтаж.",
                { inline_keyboard: [[{ text: "🎬 Создать ролик", callback_data: "panel:create" }], [{ text: "🗂 Открыть материалы", callback_data: "panel:materials" }]] });
        } catch (error) {
            await editMessage(message.chat.id, notice.message_id,
                "⚠ НЕ УДАЛОСЬ ДОБАВИТЬ ФАЙЛ\n\n" + String(error.message || "Неизвестная ошибка"),
                createBackKeyboard());
        }
    }

    async function handleText(message) {
        if (!message || !message.chat) return;
        const chatId = message.chat.id;
        const text = String(message.text || "").trim();
        if (text === "/start" || text.startsWith("/start ")) {
            if (!isAuthorized(chatId)) return showSetupInstructions(chatId);
            awaitingRevision.delete(String(chatId));
            await showHome(chatId);
            return;
        }
        if (!isAuthorized(chatId)) {
            if (!allowedChatIds.size) await showSetupInstructions(chatId);
            return;
        }
        if (getTelegramMedia(message)) return handleMediaUpload(message);
        if (text && !text.startsWith("/") && await handleRevisionText(chatId, text)) return;
        if (text === "/cancel" || text === "/menu") {
            awaitingRevision.delete(String(chatId));
            return showHome(chatId);
        }
        if (text === "/help") return sendHelp(chatId);
        if (text === "/projects") return showProjects(chatId);
        if (text === "/status") return showStatus(chatId);
        if (text === "/audio") return showAudio(chatId);
        if (text.startsWith("/")) await sendMessage(chatId, "Неизвестная команда. Откройте /help.");
    }

    async function handleReviewCallback(query, match) {
        const [, action, projectId] = match;
        const chatId = query.message.chat.id;
        const projectPath = path.join(projectsDir, projectId);
        const project = readProject(projectPath);
        if (!project) {
            await answerCallback(query, "Проект не найден.");
            return;
        }
        const review = readReview(projectPath);
        const now = new Date().toISOString();
        if (action === "revise") {
            awaitingRevision.set(String(chatId), projectId);
            await answerCallback(query, "Жду ваш комментарий.");
            await sendMessage(chatId,
                "↻ ЧТО НУЖНО ИСПРАВИТЬ?\n\n" +
                "Напишите одним сообщением, что изменить в ролике. Например: «Поставь третий фрагмент первым», «В первом оставь секунды с 4 по 9», «Замени второй фрагмент на interview.mp4», «После первого сделай плавный dissolve на 0,6 секунды» или «Удали четвёртый фрагмент».\n\n" +
                "По звуку также можно написать: «Убери фоновый шум», «Выровняй громкость», «Сделай музыку тише во время речи», «Добавь плавное начало и затухание».\n\n" +
                "Чтобы отменить ввод, отправьте /menu.");
            return;
        }
        if (action === "approve") {
            review.status = "approved";
            review.revisionNote = null;
            review.history.push({ action: "approved", at: now, chatId: String(chatId) });
            writeReview(projectPath, { ...review, updatedAt: now });
            updateProjectStatus(projectPath, { status: "approved", approvedAt: now });
            await answerCallback(query, "Ролик одобрен!");
            await sendMessage(chatId, "✓ Проект «" + (project.name || "Без названия") + "» одобрен. Отлично!");
            return;
        }
        review.status = "rejected";
        review.history.push({ action: "rejected", at: now, chatId: String(chatId) });
        writeReview(projectPath, { ...review, updatedAt: now });
        updateProjectStatus(projectPath, { status: "rejected", rejectedAt: now });
        await answerCallback(query, "Ролик отклонён.");
        await sendMessage(chatId, "Проект «" + (project.name || "Без названия") + "» отклонён.");
    }

    async function handleCallback(query) {
        if (!query || !query.message || !query.message.chat) return;
        const chatId = query.message.chat.id;
        const data = String(query.data || "");
        if (!isAuthorized(chatId)) {
            await answerCallback(query, "Нет доступа.");
            return;
        }

        const applyMatch = data.match(/^revision:apply:([a-f0-9-]{36})$/i);
        if (applyMatch) {
            await answerCallback(query, "Запускаю пересборку…");
            const projectId = applyMatch[1];
            if (typeof applyRevision !== "function") return sendMessage(chatId, "Функция применения правок пока недоступна.");
            const statusMessage = await sendMessage(chatId, "◜ ПРИМЕНЯЮ ПРАВКИ\n\nОбновляю настройки и пересобираю видео…");
            try {
                const result = await applyRevision(projectId, progress => {
                    const percent = Number(progress && progress.progress);
                    const frame = Math.floor(Date.now() / 1200);
                    const stage = String(progress && progress.message || "Пересобираю ролик…");
                    editMessage(chatId, statusMessage.message_id,
                        SPINNER[frame % SPINNER.length] + " ПЕРЕСОБИРАЮ ВИДЕО\n" +
                        "━━━━━━━━━━━━━━━━━━\n" + stage +
                        (Number.isFinite(percent) ? "\n\n" + progressBar(percent, BAR_SIZE, frame) + " " + Math.round(percent) + "%" : ""));
                });
                const sent = await notifyRenderCompleted(projectId, result);
                await editMessage(chatId, statusMessage.message_id, sent
                    ? "✓ НОВЫЙ ВАРИАНТ ГОТОВ\n\nВидео отправлено выше. Посмотрите его и выберите действие под роликом."
                    : "✓ НОВЫЙ ВАРИАНТ СОБРАН\n\nФайл слишком большой для отправки в Telegram или не удалось доставить его. Скачайте его в веб-приложении; кнопки согласования доступны в сообщении выше.");
            } catch (error) {
                await editMessage(chatId, statusMessage.message_id,
                    "⚠️ НЕ УДАЛОСЬ ПЕРЕСОБРАТЬ РОЛИК\n\n" + String(error.message || "Неизвестная ошибка") +
                    "\n\nИсходный вариант не удалён. Можно изменить запрос и попробовать снова.");
            }
            return;
        }
        const cancelMatch = data.match(/^revision:cancel:([a-f0-9-]{36})$/i);
        if (cancelMatch) {
            await answerCallback(query, "Изменения не применены.");
            return editMessage(chatId, query.message.message_id, "Изменения отменены. Исходный вариант ролика сохранён.", createBackKeyboard());
        }
        const reviewMatch = data.match(/^review:(approve|revise|reject):([a-f0-9-]{36})$/i);
        if (reviewMatch) return handleReviewCallback(query, reviewMatch);

        await answerCallback(query);
        const messageId = query.message.message_id;
        if (data === "panel:home") return showHome(chatId, messageId);
        if (data === "panel:create" || data === "workflow:start") return showStylePicker(chatId, messageId);
        if (data === "panel:projects" || data === "workflow:projects") return showProjects(chatId, messageId);
        if (data === "panel:styles" || data === "workflow:styles") return showStyles(chatId, messageId);
        if (data === "panel:materials") return showMaterials(chatId, messageId);
        if (data === "panel:status") return showStatus(chatId, messageId);
        if (data === "panel:audio") return showAudio(chatId, messageId);
        if (data === "panel:help") return showHelp(chatId, messageId);

        const projectMatch = data.match(/^panel:project:([a-f0-9-]{36})$/i);
        if (projectMatch) return showProject(chatId, projectMatch[1], messageId);
        const styleMatch = data.match(/^panel:style:([a-f0-9-]{36})$/i);
        if (styleMatch) return showStyle(chatId, styleMatch[1], messageId);
        const musicMatch = data.match(/^workflow:music:(none|\d+)$/i);
        if (musicMatch) {
            const pending = pendingMusicChoices.get(String(chatId));
            if (!pending) {
                await sendMessage(chatId, "Выбор музыки устарел. Откройте создание ролика ещё раз.");
                return;
            }
            const index = musicMatch[1] === "none" ? -1 : Number(musicMatch[1]);
            const selected = index >= 0 ? pending.musicFiles[index] : null;
            if (index >= 0 && !selected) {
                await sendMessage(chatId, "Не удалось найти выбранную дорожку. Откройте выбор музыки ещё раз.");
                return;
            }
            pendingMusicChoices.delete(String(chatId));
            try {
                await startAutomaticWorkflow(chatId, pending.styleId, selected ? selected.storedName : null);
            } catch (error) {
                await sendMessage(chatId, "Не удалось запустить создание ролика: " + String(error.message || "Неизвестная ошибка"));
            }
            return;
        }
        const workflowMatch = data.match(/^workflow:run:(default|template:[a-z0-9-]+|[a-f0-9-]{36})$/i);
        if (workflowMatch) {
            try {
                await showMusicPicker(chatId, workflowMatch[1], messageId);
            } catch (error) {
                await sendMessage(chatId, "Не удалось открыть выбор музыки: " + String(error.message || "Неизвестная ошибка"));
            }
            return;
        }
        await sendMessage(chatId, "Неизвестное действие. Откройте /start, чтобы вернуться в панель.");
    }

    async function handleUpdate(update) {
        if (update.message) await handleText(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
    }

    async function updateRenderStatusMessage(projectId, text) {
        if (!allowedChatIds.size || !isValidProjectId(projectId)) return;
        const chatId = allowedChatIds.values().next().value;
        const current = renderStatusMessages.get(projectId);
        if (!current) {
            const message = await sendMessage(chatId, text);
            renderStatusMessages.set(projectId, { chatId: String(chatId), messageId: message.message_id, text });
            return;
        }
        if (current.text === text) return;
        try {
            await editMessage(current.chatId, current.messageId, text);
            current.text = text;
        } catch (error) {
            logger.error("[Telegram] Не удалось обновить статус экспорта:", error.message);
        }
    }

    let statusScanRunning = false;
    async function scanRenderStatuses() {
        if (statusScanRunning || stopped || !allowedChatIds.size) return;
        statusScanRunning = true;
        try {
            const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && isValidProjectId(entry.name));
            for (const entry of entries) {
                const projectId = entry.name;
                const projectPath = path.join(projectsDir, projectId);
                const statusPath = path.join(projectPath, "analysis", "render-status.json");
                if (!fs.existsSync(statusPath)) continue;
                let status;
                try { status = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch (_) { continue; }
                const project = readProject(projectPath);
                const projectName = project && project.name ? project.name : "Без названия";
                if (status.status === "processing") {
                    const progress = Math.max(0, Math.min(99, Number(status.progress) || 0));
                    const stage = String(status.message || "Подготавливаю видео…");
                    if (workflowMessages.has(projectId)) {
                        await updateWorkflowMessage(allowedChatIds.values().next().value, projectId, stage, progress);
                        continue;
                    }
                    await updateRenderStatusMessage(projectId,
                        SPINNER[Math.floor(Date.now() / 1300) % SPINNER.length] + " ЭКСПОРТ ВИДЕО\nПроект: " + projectName + "\n\n" + stage +
                        "\n\n" + progressBar(progress, BAR_SIZE, Math.floor(Date.now() / 1300)) + " " + progress + "%");
                } else if (status.status === "error") {
                    if (workflowMessages.has(projectId)) {
                        finishWorkflowMessage(projectId, String(status.message || "Не удалось собрать видео"), false);
                        continue;
                    }
                    await updateRenderStatusMessage(projectId,
                        "⚠ ОШИБКА ЭКСПОРТА\nПроект: " + projectName + "\n\n" +
                        String(status.message || "Не удалось собрать видео"));
                } else if (status.status === "completed" && !status.telegramStatus && !workflowMessages.has(projectId)) {
                    await updateRenderStatusMessage(projectId,
                        "✓ ЭКСПОРТ ЗАВЕРШЁН\nПроект: " + projectName + "\n\nПодготавливаю файл к отправке…");
                }
            }
        } catch (error) {
            logger.error("[Telegram] Ошибка отслеживания статуса экспорта:", error.message);
        } finally {
            statusScanRunning = false;
        }
    }

    const renderStatusTimer = setInterval(() => {
        scanRenderStatuses().catch(error =>
            logger.error("[Telegram] Ошибка проверки статусов:", error.message)
        );
    }, 1400);
    if (typeof renderStatusTimer.unref === "function") renderStatusTimer.unref();

    async function notifyRenderCompleted(projectId, status) {
        if (!allowedChatIds.size || !isValidProjectId(projectId)) return false;
        const projectPath = path.join(projectsDir, projectId);
        const project = readProject(projectPath);
        if (!project || !status || status.status !== "completed" || !status.filename ||
            path.basename(status.filename) !== status.filename) return false;
        const outputPath = path.join(projectPath, "renders", status.filename);
        if (!fs.existsSync(outputPath)) {
            logger.warn("[Telegram] Не найден готовый файл:", outputPath);
            return false;
        }

        const chatId = allowedChatIds.values().next().value;
        const stat = fs.statSync(outputPath);
        const caption = "✦ ВАШ РОЛИК ГОТОВ\n" +
            "━━━━━━━━━━━━━━━━━━\n" +
            "Проект: " + (project.name || "Без названия") +
            "\nДлительность: " + Number(status.duration || 0).toFixed(1) + " сек." +
            "\nРазмер: " + formatBytes(stat.size) +
            "\n\nПосмотрите результат и выберите действие.";
        const keyboard = createReviewKeyboard(projectId);

        if (stat.size > MAX_VIDEO_BYTES) {
            await updateRenderStatusMessage(projectId,
                "⚠ ВИДЕО СОБРАНО\n\nФайл превышает лимит Telegram для отправки ботом. Откройте веб-приложение на компьютере, чтобы скачать ролик.");
            await sendMessage(chatId,
                caption + "\n\nФайл слишком большой для отправки в Telegram. Скачайте его в веб-приложении.",
                { reply_markup: keyboard });
            return false;
        }

        const bytes = fs.readFileSync(outputPath);
        const form = new FormData();
        form.append("chat_id", String(chatId));
        form.append("caption", caption);
        form.append("supports_streaming", "true");
        form.append("reply_markup", JSON.stringify(keyboard));
        form.append("video", new Blob([bytes], { type: "video/mp4" }), path.basename(outputPath));
        const response = await fetch(TELEGRAM_API + "/bot" + token + "/sendVideo", {
            method: "POST",
            body: form
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.description || "Не удалось отправить видео в Telegram.");
        await updateRenderStatusMessage(projectId,
            "✓ ВИДЕО ОТПРАВЛЕНО\n\nГотовый ролик уже в чате. Проверьте его и выберите действие под видео.");
        return true;
    }

    async function poll() {
        while (!stopped) {
            try {
                const updates = await call("getUpdates", {
                    offset,
                    timeout: 25,
                    allowed_updates: ["message", "callback_query"]
                });
                for (const update of updates) {
                    offset = Math.max(offset, Number(update.update_id) + 1);
                    try {
                        await handleUpdate(update);
                    } catch (error) {
                        logger.error("[Telegram] Ошибка обработки обновления:", error.message);
                    }
                }
            } catch (error) {
                if (!stopped) {
                    logger.error("[Telegram] Ошибка получения обновлений:", error.response && error.response.data
                        ? error.response.data.description
                        : error.message);
                    await new Promise(resolve => setTimeout(resolve, 5000));
                }
            }
        }
    }

    async function configureBotProfile() {
        try {
            await call("setMyName", { name: "Видеостудия" });
            await call("setMyDescription", {
                description: "Автоматическое создание коротких видео. Выбирайте стиль, получайте готовый ролик и отправляйте правки прямо в чате."
            });
            await call("setMyShortDescription", {
                short_description: "Создание и согласование видеороликов."
            });
            await call("setMyCommands", {
                commands: [
                    { command: "start", description: "Открыть панель управления" },
                    { command: "projects", description: "Последние проекты" },
                    { command: "status", description: "Состояние и лимиты Groq" },
                    { command: "audio", description: "Отчёт по звуку" },
                    { command: "help", description: "Как пользоваться ботом" },
                    { command: "cancel", description: "Отменить ввод комментария" }
                ]
            });
        } catch (error) {
            logger.error("[Telegram] Не удалось обновить профиль бота:", error.message);
        }
    }

    async function start() {
        await configureBotProfile();
        try {
            await call("deleteWebhook", { drop_pending_updates: false });
        } catch (error) {
            logger.error("[Telegram] Не удалось проверить webhook:", error.message);
        }
        pollingPromise = poll();
        logger.log("[Telegram] Бот запущен. Разрешённых чатов:", allowedChatIds.size);
    }

    start().catch(error => logger.error("[Telegram] Не удалось запустить бота:", error.message));

    return {
        configured: true,
        notifyRenderCompleted,
        stop() {
            stopped = true;
            clearInterval(renderStatusTimer);
            for (const state of workflowMessages.values()) {
                state.finished = true;
                if (state.timer) clearInterval(state.timer);
            }
            if (pollingPromise) return pollingPromise.catch(() => {});
        }
    };
}

module.exports = {
    createTelegramBot,
    parseAllowedChatIds,
    isValidProjectId,
    readReview,
    writeReview,
    createReviewKeyboard,
    createMainKeyboard,
    progressBar,
    statusLabel,
    formatBytes
};
