const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
const { recordGroqResponse, recordGroqError } = require("./groq-usage");

const TRANSCRIPTION_MODEL = process.env.GROQ_TRANSCRIPTION_MODEL || "whisper-large-v3-turbo";
const CHUNK_SECONDS = 480;

function safeName(value) {
    return path.basename(String(value || ""));
}
function formatSrtTime(seconds) {
    const ms = Math.max(0, Math.round(Number(seconds || 0) * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const milli = ms % 1000;
    return [h,m,s].map(v => String(v).padStart(2, "0")).join(":") + "," + String(milli).padStart(3, "0");
}
function segmentsToSrt(segments) {
    return (segments || []).filter(item => String(item.text || "").trim()).map((item, index) =>
        (index + 1) + "\n" + formatSrtTime(item.start) + " --> " + formatSrtTime(item.end) + "\n" + String(item.text).trim().replace(/\s+/g, " ") + "\n"
    ).join("\n");
}

function buildTimelineSrt(words, clips) {
    const cues = [];
    let timelineOffset = 0;
    for (const clip of clips || []) {
        const clipStart = Number(clip.startTime);
        const clipEnd = Number(clip.endTime);
        const selected = (words || []).filter(word =>
            word.filename === clip.filename && Number(word.end) > clipStart && Number(word.start) < clipEnd
        ).map(word => ({
            start: timelineOffset + Math.max(0, Number(word.start) - clipStart),
            end: timelineOffset + Math.min(clipEnd, Number(word.end)) - clipStart,
            text: String(word.text || "").trim()
        })).filter(word => word.text && word.end > word.start);
        for (let i = 0; i < selected.length; i += 5) {
            const group = selected.slice(i, i + 5);
            if (group.length) cues.push({
                start: group[0].start,
                end: group[group.length - 1].end,
                text: group.map(item => item.text).join(" ").replace(/\s+/g, " ")
            });
        }
        timelineOffset += Math.max(0, clipEnd - clipStart);
    }
    return segmentsToSrt(cues);
}
async function transcribeChunk(filePath, apiKey, language, storageDir) {
    const form = new FormData();
    const bytes = fs.readFileSync(filePath);
    form.append("file", new Blob([bytes], { type: "audio/mpeg" }), path.basename(filePath));
    form.append("model", TRANSCRIPTION_MODEL);
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    if (language && language !== "auto") form.append("language", language);
    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey },
        body: form,
        signal: AbortSignal.timeout(120000)
    });
    const data = await response.json().catch(() => ({}));
    if (storageDir) recordGroqResponse(storageDir, response, TRANSCRIPTION_MODEL, data.usage);
    if (!response.ok) {
        if (storageDir) recordGroqError(storageDir, data.error?.message || "Groq HTTP " + response.status, TRANSCRIPTION_MODEL);
        const error = new Error(data.error?.message || "Сервис распознавания вернул HTTP " + response.status);
        error.statusCode = response.status === 429 ? 503 : 502;
        throw error;
    }
    const words = Array.isArray(data.words) ? data.words : [];
    const segments = Array.isArray(data.segments) ? data.segments : [];
    const normalized = words.length
        ? words.map(word => ({ start: Number(word.start), end: Number(word.end), text: String(word.word || word.text || "").trim() }))
        : segments.map(segment => ({ start: Number(segment.start), end: Number(segment.end), text: String(segment.text || "").trim() }));
    return normalized.filter(item => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start && item.text);
}
async function hasAudio(sourcePath) {
    try {
        const result = await execFileAsync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", sourcePath], { maxBuffer: 1024 * 1024 });
        return Boolean(result.stdout.trim());
    } catch (_) {
        return false;
    }
}
async function extractChunks(sourcePath, outputDir) {
    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });
    await execFileAsync("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-i", sourcePath, "-vn",
        "-ac", "1", "-ar", "16000", "-b:a", "64k",
        "-f", "segment", "-segment_time", String(CHUNK_SECONDS), "-reset_timestamps", "1",
        path.join(outputDir, "audio-%03d.mp3")
    ], { maxBuffer: 5 * 1024 * 1024 });
    return fs.readdirSync(outputDir).filter(name => /^audio-\d{3}\.mp3$/.test(name)).sort();
}
async function transcribeProject(projectPath, projectId, options = {}) {
    const apiKey = String(process.env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
        const error = new Error("Для автоматических субтитров нужен настроенный GROQ_API_KEY.");
        error.statusCode = 503;
        throw error;
    }
    const filesDir = path.join(projectPath, "files");
    const indexPath = path.join(projectPath, "files-index.json");
    let fileIndex = {};
    if (fs.existsSync(indexPath)) {
        try { fileIndex = JSON.parse(fs.readFileSync(indexPath, "utf8")); } catch (_) {}
    }
    const entries = fs.readdirSync(filesDir, { withFileTypes: true }).filter(item => item.isFile());
    let sources = entries.filter(entry => {
        const ext = path.extname(entry.name).toLowerCase();
        return [".mp4",".mov",".mkv",".avi",".webm",".m4v",".mpeg",".mpg",".mp3",".wav",".m4a",".aac",".ogg",".flac",".opus"].includes(ext);
    });
    const selectionPath = path.join(projectPath, "media-selection.json");
    if (fs.existsSync(selectionPath)) {
        try {
            const selected = new Set(JSON.parse(fs.readFileSync(selectionPath, "utf8")));
            sources = sources.filter(entry => selected.has(entry.name));
        } catch (_) {}
    }
    if (!sources.length) {
        const error = new Error("В проекте нет видео или аудио со звуковой дорожкой.");
        error.statusCode = 400;
        throw error;
    }
    const allSegments = [];
    const audioSources = [];
    for (const entry of sources) {
        if (await hasAudio(path.join(filesDir, entry.name))) audioSources.push(entry);
    }
    if (!audioSources.length) {
        const error = new Error("В загруженных видео и аудиофайлах не найдено звуковых дорожек.");
        error.statusCode = 400;
        throw error;
    }
    const tempRoot = path.join(projectPath, "analysis", "transcription-temp");
    fs.mkdirSync(path.dirname(tempRoot), { recursive: true });
    let completed = 0;
    for (const entry of audioSources) {
        const sourcePath = path.join(filesDir, entry.name);
        const sourceTemp = path.join(tempRoot, path.parse(entry.name).name.replace(/[^a-z0-9_-]/gi, "_") + "-" + completed);
        try {
            const chunks = await extractChunks(sourcePath, sourceTemp);
            for (let i = 0; i < chunks.length; i++) {
                const chunkPath = path.join(sourceTemp, chunks[i]);
                const words = await transcribeChunk(chunkPath, apiKey, options.language || "ru", path.resolve(projectPath, "..", ".."));
                const offset = i * CHUNK_SECONDS;
                words.forEach(word => allSegments.push({
                    filename: entry.name,
                    displayName: fileIndex[entry.name] || entry.name,
                    start: Number((word.start + offset).toFixed(3)),
                    end: Number((word.end + offset).toFixed(3)),
                    text: word.text
                }));
            }
            completed++;
        } catch (error) {
            if (error.code === "ENOENT") {
                throw new Error("Не найден FFmpeg. Установите FFmpeg и FFprobe и добавьте их в PATH.");
            }
            throw new Error("Не удалось распознать «" + (fileIndex[entry.name] || entry.name) + "»: " + error.message);
        } finally {
            fs.rmSync(sourceTemp, { recursive: true, force: true });
        }
    }
    const result = {
        projectId,
        provider: "Groq",
        model: TRANSCRIPTION_MODEL,
        language: options.language || "ru",
        createdAt: new Date().toISOString(),
        sources: completed,
        words: allSegments.sort((a,b) => a.filename.localeCompare(b.filename) || a.start - b.start)
    };
    const analysisDir = path.join(projectPath, "analysis");
    fs.mkdirSync(analysisDir, { recursive: true });
    fs.writeFileSync(path.join(analysisDir, "subtitles.json"), JSON.stringify(result, null, 2), "utf8");
    const draftPath = path.join(analysisDir, "draft.json");
    const draft = fs.existsSync(draftPath) ? JSON.parse(fs.readFileSync(draftPath, "utf8")) : null;
    fs.writeFileSync(path.join(analysisDir, "subtitles.srt"),
        draft ? buildTimelineSrt(allSegments, draft.clips) : segmentsToSrt(allSegments), "utf8");
    return result;
}
function readSubtitles(projectPath) {
    const filename = path.join(projectPath, "analysis", "subtitles.json");
    if (!fs.existsSync(filename)) return null;
    try { return JSON.parse(fs.readFileSync(filename, "utf8")); } catch (_) { return null; }
}
module.exports = { transcribeProject, readSubtitles, segmentsToSrt, buildTimelineSrt, formatSrtTime, TRANSCRIPTION_MODEL };
