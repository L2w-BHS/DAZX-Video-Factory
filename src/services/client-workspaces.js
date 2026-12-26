const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { normalizeSettings, DEFAULT_SETTINGS } = require("./prompt-editor");

const ID_PATTERN = /^[a-f0-9-]{36}$/i;
const MEDIA_EXTENSIONS = new Set([
    ".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mpeg", ".mpg",
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tiff", ".avif", ".mp3", ".wav",
    ".m4a", ".aac", ".ogg", ".flac", ".opus"
]);
const VISUAL_EXTENSIONS = new Set([
    ".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mpeg", ".mpg",
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"
]);

function clientRoot(storageDir) {
    return path.join(storageDir, "clients");
}

function isValidClientId(value) {
    return ID_PATTERN.test(String(value || ""));
}

function clientPath(storageDir, clientId) {
    if (!isValidClientId(clientId)) {
        const error = new Error("Некорректный ID клиента.");
        error.statusCode = 400;
        throw error;
    }
    const root = path.resolve(clientRoot(storageDir));
    const target = path.resolve(root, clientId);
    if (!target.startsWith(root + path.sep)) {
        const error = new Error("Некорректный путь клиента.");
        error.statusCode = 400;
        throw error;
    }
    return target;
}

function readJson(filename, fallback) {
    try {
        return fs.existsSync(filename)
            ? JSON.parse(fs.readFileSync(filename, "utf8"))
            : fallback;
    } catch (_) {
        return fallback;
    }
}

function writeJson(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, JSON.stringify(value, null, 2), "utf8");
}

function getClient(storageDir, clientId) {
    const folder = clientPath(storageDir, clientId);
    const filename = path.join(folder, "client.json");
    if (!fs.existsSync(filename)) return null;
    const client = readJson(filename, null);
    if (!client) return null;
    const materialsDir = path.join(folder, "materials");
    const trainingDir = path.join(folder, "training");
    const stylesDir = path.join(folder, "styles");
    const projectsDir = path.join(folder, "projects");
    const files = dir => fs.existsSync(dir)
        ? fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isFile()).map(item => item.name)
        : [];
    const styles = files(stylesDir).filter(name => name.endsWith(".json")).map(name =>
        readJson(path.join(stylesDir, name), null)
    ).filter(Boolean);
    return {
        ...client,
        counts: {
            materials: files(materialsDir).length,
            training: files(trainingDir).length,
            styles: styles.length,
            projects: files(projectsDir).length
        },
        materials: files(materialsDir).map(name => ({
            name: name.replace(/^\d+-[a-f0-9-]{36}-/i, ""),
            storedName: name,
            size: fs.statSync(path.join(materialsDir, name)).size,
            type: MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase()) ? "media" : "other"
        })),
        training: files(trainingDir).map(name => ({
            name: name.replace(/^\d+-[a-f0-9-]{36}-/i, ""),
            storedName: name,
            size: fs.statSync(path.join(trainingDir, name)).size,
            type: VISUAL_EXTENSIONS.has(path.extname(name).toLowerCase()) ? "visual" : "other"
        })),
        styles
    };
}

function listClients(storageDir) {
    const root = clientRoot(storageDir);
    fs.mkdirSync(root, { recursive: true });
    return fs.readdirSync(root, { withFileTypes: true })
        .filter(item => item.isDirectory() && isValidClientId(item.name))
        .map(item => getClient(storageDir, item.name))
        .filter(Boolean)
        .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
}

function createClient(storageDir, input = {}) {
    const name = String(input.name || "").trim();
    if (!name || name.length > 100) {
        const error = new Error("Название клиента должно содержать от 1 до 100 символов.");
        error.statusCode = 400;
        throw error;
    }
    const id = crypto.randomUUID();
    const folder = clientPath(storageDir, id);
    for (const name of ["materials", "training", "styles", "projects"]) {
        fs.mkdirSync(path.join(folder, name), { recursive: true });
    }
    const client = {
        id,
        name,
        notes: String(input.notes || "").trim().slice(0, 1000),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    writeJson(path.join(folder, "client.json"), client);
    return getClient(storageDir, id);
}

function touchClient(storageDir, clientId) {
    const folder = clientPath(storageDir, clientId);
    const filename = path.join(folder, "client.json");
    const client = readJson(filename, null);
    if (!client) return;
    client.updatedAt = new Date().toISOString();
    writeJson(filename, client);
}

function getClientFolder(storageDir, clientId, section) {
    if (!["materials", "training", "styles", "projects"].includes(section)) {
        const error = new Error("Неизвестная папка клиента.");
        error.statusCode = 400;
        throw error;
    }
    const folder = clientPath(storageDir, clientId);
    if (!fs.existsSync(path.join(folder, "client.json"))) {
        const error = new Error("Клиент не найден.");
        error.statusCode = 404;
        throw error;
    }
    const target = path.join(folder, section);
    fs.mkdirSync(target, { recursive: true });
    return target;
}

function getOrCreateDefaultWorkspace(storageDir) {
    const marker = path.join(storageDir, "workspace.json");
    const saved = readJson(marker, null);
    if (saved && isValidClientId(saved.id)) {
        const existing = getClient(storageDir, saved.id);
        if (existing) return existing;
    }
    const existing = listClients(storageDir);
    if (existing.length) {
        writeJson(marker, { id: existing[0].id, createdAt: new Date().toISOString() });
        return existing[0];
    }
    const workspace = createClient(storageDir, { name: "Моё рабочее пространство" });
    writeJson(marker, { id: workspace.id, createdAt: new Date().toISOString() });
    return workspace;
}

function createStyle(storageDir, clientId, input = {}) {
    const folder = getClientFolder(storageDir, clientId, "styles");
    const name = String(input.name || "").trim();
    if (!name || name.length > 80) {
        const error = new Error("Название стиля должно содержать от 1 до 80 символов.");
        error.statusCode = 400;
        throw error;
    }
    const style = {
        id: crypto.randomUUID(),
        clientId,
        name,
        description: String(input.description || "").trim().slice(0, 500),
        editingRules: String(input.editingRules || "").trim().slice(0, 2000),
        settings: normalizeSettings(input.settings || DEFAULT_SETTINGS),
        sourceFiles: Array.isArray(input.sourceFiles) ? input.sourceFiles.map(String).slice(0, 30) : [],
        analysis: input.analysis && typeof input.analysis === "object" ? input.analysis : null,
        status: input.analysis?.provider === "Groq" ? "analyzed" : "manual",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    writeJson(path.join(folder, style.id + ".json"), style);
    touchClient(storageDir, clientId);
    return style;
}

function updateStyle(storageDir, clientId, styleId, input = {}) {
    if (!isValidClientId(styleId)) return null;
    const folder = getClientFolder(storageDir, clientId, "styles");
    const filename = path.join(folder, styleId + ".json");
    if (!fs.existsSync(filename)) return null;
    const style = readJson(filename, null);
    if (!style || style.clientId !== clientId) return null;
    const updated = {
        ...style,
        name: String(input.name || style.name).trim().slice(0, 80),
        description: String(input.description ?? style.description).trim().slice(0, 500),
        editingRules: String(input.editingRules ?? style.editingRules).trim().slice(0, 2000),
        settings: normalizeSettings(input.settings || style.settings),
        updatedAt: new Date().toISOString()
    };
    writeJson(filename, updated);
    touchClient(storageDir, clientId);
    return updated;
}

function learnFromRevision(storageDir, project, note) {
    if (!project || !project.clientId || !project.styleId) return false;
    const safeNote = String(note || "").trim().slice(0, 1500);
    if (!safeNote) return false;
    const folder = getClientFolder(storageDir, project.clientId, "styles");
    const filename = path.join(folder, project.styleId + ".json");
    if (!fs.existsSync(filename)) return false;
    const style = readJson(filename, null);
    if (!style || style.clientId !== project.clientId) return false;
    const feedback = Array.isArray(style.feedback) ? style.feedback : [];
    feedback.push({ note: safeNote, projectId: project.id, at: new Date().toISOString() });
    style.feedback = feedback.slice(-50);
    style.updatedAt = new Date().toISOString();
    writeJson(filename, style);
    touchClient(storageDir, project.clientId);
    return true;
}

function createProjectFromClient(storageDir, projectsDir, clientId, input = {}) {
    const client = getClient(storageDir, clientId);
    if (!client) {
        const error = new Error("Клиент не найден.");
        error.statusCode = 404;
        throw error;
    }
    const sourceDir = getClientFolder(storageDir, clientId, "materials");
    const media = fs.readdirSync(sourceDir, { withFileTypes: true })
        .filter(item => item.isFile() && MEDIA_EXTENSIONS.has(path.extname(item.name).toLowerCase()))
        .map(item => item.name);
    const visual = media.filter(name => VISUAL_EXTENSIONS.has(path.extname(name).toLowerCase()));
    if (!visual.length) {
        const error = new Error("В папке материалов пока нет видео или фотографий. Сначала добавьте исходники.");
        error.statusCode = 400;
        throw error;
    }

    const style = Object.prototype.hasOwnProperty.call(input, "styleId")
        ? (input.styleId ? client.styles.find(item => item.id === input.styleId) : null)
        : client.styles[0] || null;
    if (input.styleId && !style) {
        const error = new Error("Выбранный стиль не найден.");
        error.statusCode = 404;
        throw error;
    }

    const id = crypto.randomUUID();
    const projectPath = path.join(projectsDir, id);
    const filesDir = path.join(projectPath, "files");
    fs.mkdirSync(filesDir, { recursive: true });
    const index = {};
    const selected = [];
    for (const sourceName of media) {
        const extension = path.extname(sourceName).toLowerCase();
        const storedName = Date.now() + "-" + crypto.randomUUID() + extension;
        fs.copyFileSync(path.join(sourceDir, sourceName), path.join(filesDir, storedName));
        index[storedName] = sourceName;
        if (VISUAL_EXTENSIONS.has(extension)) selected.push(storedName);
    }

    const projectName = String(input.name || "").trim().slice(0, 100) ||
        (client.name + " — " + new Date().toLocaleDateString("ru-RU"));
    const project = {
        id,
        name: projectName,
        clientId,
        clientName: client.name,
        styleId: style ? style.id : null,
        styleName: style ? style.name : null,
        styleProfile: style ? {
            name: style.name,
            description: style.description,
            editingRules: style.editingRules,
            analysis: style.analysis || null,
            feedback: Array.isArray(style.feedback) ? style.feedback.slice(-20) : []
        } : null,
        templateId: "clean",
        templateName: style ? style.name : "Стиль клиента",
        status: "created",
        source: "client_workspace",
        createdAt: new Date().toISOString()
    };
    writeJson(path.join(projectPath, "project.json"), project);
    writeJson(path.join(projectPath, "files-index.json"), index);
    writeJson(path.join(projectPath, "media-selection.json"), selected);
    const settings = style ? style.settings : DEFAULT_SETTINGS;
    writeJson(path.join(projectPath, "analysis", "editor-settings.json"), normalizeSettings(settings));
    const clientProjects = getClientFolder(storageDir, clientId, "projects");
    writeJson(path.join(clientProjects, id + ".json"), {
        projectId: id,
        name: projectName,
        styleId: project.styleId,
        createdAt: project.createdAt
    });
    touchClient(storageDir, clientId);
    return { ...project, files: Object.keys(index) };
}

module.exports = {
    ID_PATTERN,
    MEDIA_EXTENSIONS,
    VISUAL_EXTENSIONS,
    isValidClientId,
    clientRoot,
    clientPath,
    getClient,
    listClients,
    getOrCreateDefaultWorkspace,
    createClient,
    getClientFolder,
    createStyle,
    updateStyle,
    learnFromRevision,
    createProjectFromClient
};
