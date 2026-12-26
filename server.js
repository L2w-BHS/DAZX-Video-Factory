
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { analyzeProject } = require("./src/services/media-analysis");
const { analyzeProjectLocally } = require("./src/services/local-scene-analysis");
const { buildDraft } = require("./src/services/draft-builder");

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PROJECTS_DIR = path.join(__dirname, "storage", "projects");

fs.mkdirSync(PROJECTS_DIR, { recursive: true });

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
        ai: process.env.OPENAI_API_KEY ? "configured" : "local_ready",
        telegram: "not_connected"
    });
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

        const id = crypto.randomUUID();
        const projectPath = path.join(PROJECTS_DIR, id);

        fs.mkdirSync(path.join(projectPath, "files"), {
            recursive: true
        });

        const project = {
            id,
            name,
            status: "created",
            createdAt: new Date().toISOString()
        };

        fs.writeFileSync(
            path.join(projectPath, "project.json"),
            JSON.stringify(project, null, 2),
            "utf8"
        );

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

app.post(
    "/api/projects/:id/upload",
    (req, res, next) => {
        if (!safeId(req.params.id)) {
            return res.status(400).json({
                error: "Некорректный ID проекта"
            });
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
        const files = fs.existsSync(filesPath)
            ? fs.readdirSync(filesPath, { withFileTypes: true })
                .filter(item => item.isFile())
                .map(item => {
                    const fullPath = path.join(filesPath, item.name);
                    const stat = fs.statSync(fullPath);
                    return {
                        name: item.name,
                        size: stat.size,
                        modifiedAt: stat.mtime.toISOString(),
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

app.get("/project/:id", (req, res) => {
    if (!safeId(req.params.id)) {
        return res.status(400).send("Некорректный ID проекта");
    }
    res.sendFile(path.join(__dirname, "public", "project.html"));
});

// Анализ материалов проекта: метаданные и кадры из каждого видео
app.post("/api/projects/:id/analyze", async (req, res) => {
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

app.post("/api/projects/:id/ai-scenes", async (req, res) => {
    try {
        if (!safeId(req.params.id)) return res.status(400).json({ error: "Некорректный ID проекта" });
        const projectPath = path.join(PROJECTS_DIR, req.params.id);
        if (!fs.existsSync(path.join(projectPath, "project.json"))) return res.status(404).json({ error: "Проект не найден" });
        const result = await analyzeProjectLocally(projectPath, req.params.id);
        res.json(result);
    } catch (error) {
        console.error("Ошибка ИИ-анализа сцен:", error);
        res.status(error.statusCode || 500).json({ error: error.message || "Не удалось выполнить ИИ-анализ" });
    }
});

app.post("/api/projects/:id/draft", (req, res) => {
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

app.listen(PORT, () => {
    console.log("--------------------------------");
    console.log("DAZX VIDEO FACTORY");
    console.log("--------------------------------");
    console.log(`Server: http://localhost:${PORT}`);
    console.log("Status: ONLINE");
});
