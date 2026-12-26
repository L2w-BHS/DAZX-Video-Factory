
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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
        ai: "not_connected",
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

const PORT = process.env.PORT || 3001;

app.listen(PORT, () => {
    console.log("--------------------------------");
    console.log("DAZX VIDEO FACTORY");
    console.log("--------------------------------");
    console.log(`Server: http://localhost:${PORT}`);
    console.log("Status: ONLINE");
});
