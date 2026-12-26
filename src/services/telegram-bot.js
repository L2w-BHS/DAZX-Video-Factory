const fs = require("fs");
const path = require("path");
const axios = require("axios");

const TELEGRAM_API = "https://api.telegram.org";
const PROJECT_ID_PATTERN = /^[a-f0-9-]{36}$/i;
const MAX_VIDEO_BYTES = 49 * 1024 * 1024;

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

function createReviewKeyboard(projectId) {
    return {
        inline_keyboard: [
            [
                { text: "Одобрить", callback_data: "review:approve:" + projectId },
                { text: "На доработку", callback_data: "review:revise:" + projectId }
            ],
            [
                { text: "Отклонить", callback_data: "review:reject:" + projectId }
            ]
        ]
    };
}

function createTelegramBot(options = {}) {
    const token = options.token !== undefined
        ? String(options.token || "").trim()
        : String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
    const projectsDir = options.projectsDir;
    const allowedChatIds = options.allowedChatIds || parseAllowedChatIds();
    const logger = options.logger || console;
    let stopped = false;
    let offset = 0;
    let pollingPromise = null;
    const awaitingRevision = new Set();

    if (!token) {
        return {
            configured: false,
            stop() {}
        };
    }

    if (!projectsDir) {
        throw new Error("Для Telegram-бота не указан путь к папке проектов.");
    }

    const api = axios.create({
        baseURL: TELEGRAM_API + "/bot" + token,
        timeout: 35000
    });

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

    function isAuthorized(chatId) {
        return allowedChatIds.has(String(chatId));
    }

    async function showSetupInstructions(chatId) {
        await sendMessage(
            chatId,
            "DAZX подключён к Telegram, но этот чат ещё не разрешён.\n\n" +
            "Ваш chat_id: " + chatId + "\n\n" +
            "Добавьте его в .env:\nTELEGRAM_CHAT_ID=" + chatId +
            "\n\nЗатем перезапустите DAZX. Не отправляйте токен бота другим людям."
        );
    }

    async function sendProjects(chatId) {
        const projects = fs.readdirSync(projectsDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && isValidProjectId(entry.name))
            .map(entry => {
                const folder = path.join(projectsDir, entry.name);
                const project = readProject(folder);
                if (!project) return null;
                const review = readReview(folder);
                return { ...project, reviewStatus: review.status };
            })
            .filter(Boolean)
            .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
            .slice(0, 8);

        if (!projects.length) {
            await sendMessage(chatId, "Пока нет проектов. Создайте первый проект в DAZX.");
            return;
        }

        const lines = projects.map((project, index) => {
            const status = project.reviewStatus === "approved" ? "одобрен"
                : project.reviewStatus === "revision_requested" ? "нужна доработка"
                    : project.reviewStatus === "rejected" ? "отклонён"
                        : project.status === "created" ? "создан" : String(project.status || "в работе");
            return (index + 1) + ". " + (project.name || "Без названия") + " — " + status;
        });
        await sendMessage(chatId, "Последние проекты DAZX:\n\n" + lines.join("\n"));
    }

    async function sendHelp(chatId) {
        await sendMessage(chatId,
            "DAZX Video Factory\n\n" +
            "/start — подключение\n" +
            "/help — помощь\n" +
            "/projects — последние проекты\n" +
            "/status — состояние бота\n\n" +
            "Когда ролик будет готов, я пришлю его сюда. Под видео появятся кнопки для согласования."
        );
    }

    async function handleText(message) {
        if (!message || !message.chat) return;
        const chatId = message.chat.id;
        const text = String(message.text || "").trim();

        if (text === "/start" || text.startsWith("/start ")) {
            if (!isAuthorized(chatId)) {
                await showSetupInstructions(chatId);
                return;
            }
            await sendMessage(chatId, "DAZX на связи! Буду присылать сюда готовые ролики и запросы на согласование.");
            await sendHelp(chatId);
            return;
        }

        if (!isAuthorized(chatId)) {
            if (!allowedChatIds.size) {
                await showSetupInstructions(chatId);
            }
            return;
        }

        if (awaitingRevision.has(String(chatId)) && text && !text.startsWith("/")) {
            awaitingRevision.delete(String(chatId));
            const pendingFile = path.join(projectsDir, ".telegram-pending-revision.json");
            let pending = null;
            try { pending = JSON.parse(fs.readFileSync(pendingFile, "utf8")); } catch (_) {}
            if (!pending || !isValidProjectId(pending.projectId)) {
                await sendMessage(chatId, "Не нашёл проект, для которого запрашивалась доработка. Откройте /projects.");
                return;
            }
            const projectPath = path.join(projectsDir, pending.projectId);
            const review = readReview(projectPath);
            const note = text.slice(0, 1500);
            review.status = "revision_requested";
            review.revisionNote = note;
            review.updatedAt = new Date().toISOString();
            review.history.push({ action: "revision_requested", note, at: review.updatedAt, chatId: String(chatId) });
            writeReview(projectPath, review);
            updateProjectStatus(projectPath, { status: "revision_requested", revisionRequestedAt: review.updatedAt });
            fs.rmSync(pendingFile, { force: true });
            await sendMessage(chatId, "Запрос на доработку сохранён для проекта. Комментарий:\n" + note +
                "\n\nСейчас это фиксирует задачу и комментарий; автоматический повторный монтаж будет добавлен отдельным этапом.");
            return;
        }

        if (text === "/help") return sendHelp(chatId);
        if (text === "/projects") return sendProjects(chatId);
        if (text === "/status") {
            await sendMessage(chatId, "Бот DAZX работает. Разрешённый чат подключён. Ожидаю готовые ролики.");
            return;
        }
        if (text.startsWith("/")) {
            await sendMessage(chatId, "Не знаю такую команду. Используйте /help.");
        }
    }

    async function handleCallback(query) {
        if (!query || !query.message || !query.message.chat) return;
        const chatId = query.message.chat.id;
        const data = String(query.data || "");
        const match = data.match(/^review:(approve|revise|reject):([a-f0-9-]{36})$/i);
        if (!match) {
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Неизвестное действие." });
            return;
        }
        if (!isAuthorized(chatId)) {
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Нет доступа." });
            return;
        }

        const [, action, projectId] = match;
        const projectPath = path.join(projectsDir, projectId);
        const project = readProject(projectPath);
        if (!project) {
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Проект не найден." });
            return;
        }

        const review = readReview(projectPath);
        const now = new Date().toISOString();

        if (action === "revise") {
            const pendingFile = path.join(projectsDir, ".telegram-pending-revision.json");
            fs.writeFileSync(pendingFile, JSON.stringify({ projectId, chatId: String(chatId), createdAt: now }, null, 2), "utf8");
            awaitingRevision.add(String(chatId));
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Жду комментарий." });
            await sendMessage(chatId, "Что нужно исправить в проекте «" + (project.name || "Без названия") + "»? Напишите одним сообщением.");
            return;
        }

        if (action === "approve") {
            review.status = "approved";
            review.revisionNote = null;
            review.history.push({ action: "approved", at: now, chatId: String(chatId) });
            writeReview(projectPath, { ...review, updatedAt: now });
            updateProjectStatus(projectPath, { status: "approved", approvedAt: now });
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Ролик одобрен!" });
            await sendMessage(chatId, "Проект «" + (project.name || "Без названия") + "» одобрен.");
        } else {
            review.status = "rejected";
            review.history.push({ action: "rejected", at: now, chatId: String(chatId) });
            writeReview(projectPath, { ...review, updatedAt: now });
            updateProjectStatus(projectPath, { status: "rejected", rejectedAt: now });
            await call("answerCallbackQuery", { callback_query_id: query.id, text: "Ролик отклонён." });
            await sendMessage(chatId, "Проект «" + (project.name || "Без названия") + "» отклонён.");
        }
    }

    async function handleUpdate(update) {
        if (update.message) await handleText(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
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

    const renderStatusMessages = new Map();
    let statusScanRunning = false;

    async function updateRenderStatusMessage(projectId, text) {
        if (!allowedChatIds.size || !isValidProjectId(projectId)) return;
        const chatId = allowedChatIds.values().next().value;
        const current = renderStatusMessages.get(projectId);

        if (!current) {
            const message = await sendMessage(chatId, text);
            renderStatusMessages.set(projectId, {
                chatId: String(chatId),
                messageId: message.message_id,
                text
            });
            return;
        }

        if (current.text === text) return;
        try {
            await call("editMessageText", {
                chat_id: current.chatId,
                message_id: current.messageId,
                text,
                disable_web_page_preview: true
            });
            current.text = text;
        } catch (error) {
            // Telegram отвечает ошибкой, если текст фактически не изменился.
            if (!String(error.message).includes("message is not modified")) {
                logger.error("[Telegram] Не удалось обновить статус экспорта:", error.message);
            }
        }
    }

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
                try {
                    status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
                } catch (_) {
                    continue;
                }

                const project = readProject(projectPath);
                const projectName = project && project.name ? project.name : "Без названия";

                if (status.status === "processing") {
                    const progress = Math.max(0, Math.min(99, Number(status.progress) || 0));
                    const stage = String(status.message || "Подготавливаю видео…");
                    const text = "🎬 DAZX — экспорт видео\nПроект: " + projectName +
                        "\n\n" + stage + "\nПрогресс: " + progress + "%";
                    await updateRenderStatusMessage(projectId, text);
                } else if (status.status === "error") {
                    await updateRenderStatusMessage(projectId,
                        "❌ DAZX — ошибка экспорта\nПроект: " + projectName +
                        "\n\n" + String(status.message || "Не удалось собрать видео"));
                } else if (status.status === "completed" && !status.telegramStatus) {
                    await updateRenderStatusMessage(projectId,
                        "✅ DAZX — экспорт завершён\nПроект: " + projectName +
                        "\n\nПодготавливаю готовый файл к отправке в Telegram…");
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
    }, 1200);
    if (typeof renderStatusTimer.unref === "function") renderStatusTimer.unref();

    async function notifyRenderCompleted(projectId, status) {
        if (!allowedChatIds.size) {
            logger.warn("[Telegram] Ролик готов, но TELEGRAM_CHAT_ID не настроен.");
            return false;
        }
        if (!isValidProjectId(projectId)) return false;
        const projectPath = path.join(projectsDir, projectId);
        const project = readProject(projectPath);
        if (!project || !status || status.status !== "completed" || !status.filename ||
            path.basename(status.filename) !== status.filename) return false;

        const outputPath = path.join(projectPath, "renders", status.filename);
        if (!fs.existsSync(outputPath)) {
            logger.warn("[Telegram] Не найден готовый файл:", outputPath);
            return false;
        }

        const caption = "Готов ролик: " + (project.name || "Без названия") +
            "\nДлительность: " + Number(status.duration || 0).toFixed(1) + " сек." +
            "\nРазмер: " + formatBytes(status.size) +
            "\n\nПроверьте результат и выберите действие.";
        const keyboard = createReviewKeyboard(projectId);
        const stat = fs.statSync(outputPath);

        await updateRenderStatusMessage(projectId,
            "📤 DAZX — отправляю готовое видео в Telegram…\nПроект: " + (project.name || "Без названия") +
            "\nРазмер файла: " + formatBytes(stat.size));

        if (stat.size > MAX_VIDEO_BYTES) {
            await updateRenderStatusMessage(projectId,
                "⚠️ DAZX — видео собрано, но файл превышает лимит отправки Telegram-ботом. Откройте DAZX на компьютере, чтобы скачать ролик.");
            await sendMessage(allowedChatIds.values().next().value,
                caption + "\n\nФайл больше лимита Telegram для отправки ботом. Откройте DAZX на компьютере, чтобы посмотреть результат.",
                { reply_markup: keyboard });
            return false;
        }

        const bytes = fs.readFileSync(outputPath);
        const form = new FormData();
        form.append("chat_id", allowedChatIds.values().next().value);
        form.append("caption", caption);
        form.append("supports_streaming", "true");
        form.append("reply_markup", JSON.stringify(keyboard));
        form.append("video", new Blob([bytes], { type: "video/mp4" }), path.basename(outputPath));
        try {
            const response = await fetch(TELEGRAM_API + "/bot" + token + "/sendVideo", {
                method: "POST",
                body: form
            });
            const result = await response.json();
            if (!response.ok || !result.ok) {
                throw new Error(result.description || "Не удалось отправить видео в Telegram.");
            }
            await updateRenderStatusMessage(projectId,
                "✅ DAZX — видео успешно отправлено!\nПроект: " + (project.name || "Без названия") +
                "\n\nВыбери действие под отправленным видео: одобрить, отправить на доработку или отклонить.");
            return true;
        } catch (error) {
            await updateRenderStatusMessage(projectId,
                "❌ DAZX — не удалось отправить видео в Telegram\nПроект: " + (project.name || "Без названия") +
                "\n\nПричина: " + String(error.message || "неизвестная ошибка"));
            throw error;
        }
    }

    async function start() {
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
    formatBytes
};
