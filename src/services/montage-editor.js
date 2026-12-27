const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const { execFile } = require("child_process");
const execFileAsync = promisify(execFile);
const { getMediaType } = require("./media-analysis");
const { recordGroqResponse, recordGroqError, waitForOutputBudget, waitForInputBudget } = require("./groq-usage");

function fail(message) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
}

function readJson(filename, fallback) {
    try { return JSON.parse(fs.readFileSync(filename, "utf8")); } catch (_) { return fallback; }
}

function fileLabel(filename, index) {
    return String(index[filename] || filename);
}

async function getDuration(filename) {
    const result = await execFileAsync("ffprobe", [
        "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filename
    ], { maxBuffer: 1024 * 1024 });
    const duration = Number(result.stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) fail("Не удалось определить длительность нового исходника.");
    return duration;
}

function parseModelJson(raw) {
    const clean = String(raw || "").replace(/^\s*\x60{3}(?:json)?/i, "").replace(/\x60{3}\s*$/, "");
    try { return JSON.parse(clean); } catch (_) { fail("ИИ вернул некорректный план монтажа. Переформулируйте запрос."); }
}

async function requestPlan(note, clips, availableFiles, storageDir) {
    const apiKey = String(process.env.GROQ_API_KEY || "").trim();
    if (!apiKey) {
        const error = new Error("Для интеллектуального разбора монтажных команд нужен настроенный GROQ_API_KEY. Исходный ролик не изменён.");
        error.statusCode = 503;
        throw error;
    }
    const model = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
    await waitForInputBudget(model, 1500);
    await waitForOutputBudget(model, 450);
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
            model,
            temperature: 0.1,
            max_completion_tokens: 450,
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "system",
                    content: [
                        "Ты профессиональный ассистент видеомонтажа. Разбери русскую команду и верни только JSON {explanation:string, operations:array}.",
                        "Нумерация клипов для пользователя начинается с 1 и соответствует текущему порядку.",
                        "Допустимые операции: {type:'reorder',from:number,to:number}; {type:'trim',clip:number,start:number,end:number}; {type:'replace',clip:number,filename:string}; {type:'remove',clip:number}; {type:'transition',after:number,name:'fade'|'dissolve'|'wipeleft'|'slideright'|'smoothleft'|'fadeblack',duration:number}.",
                        "Время trim — секунды исходного файла, а не позиция на общей шкале. Не выдумывай имена файлов: для replace используй только точное имя из доступного списка (можно originalName или storedName, но верни storedName).",
                        "Если запрос неоднозначен, operations=[] и объясни, какой номер или файл нужно уточнить. Не делай предположений о желаемом фрагменте.",
                        "Переход задаётся ПОСЛЕ указанного номера клипа. duration в диапазоне 0.3..1.2 секунды. Не создавай переход после последнего клипа.",
                        "Если команда не относится к монтажной структуре, верни пустой operations. Не включай операции по титрам, цвету или звуку.",
                        "Не утверждай, что изменения уже применены. Верни корректный JSON."
                    ].join(" ")
                },
                {
                    role: "user",
                    content: JSON.stringify({
                        command: String(note).slice(0, 1500),
                        currentClips: clips.map((clip, i) => ({
                            number: i + 1,
                            filename: clip.filename,
                            start: clip.startTime,
                            end: clip.endTime,
                            sourceStart: clip.sourceStartTime ?? clip.startTime,
                            sourceEnd: clip.sourceEndTime ?? clip.endTime,
                            duration: Number(clip.endTime) - Number(clip.startTime),
                            transitionAfter: clip.transitionAfter || null
                        })),
                        availableFiles
                    })
                }
            ]
        }),
        signal: AbortSignal.timeout(45000)
    });
    const data = await response.json().catch(() => ({}));
    if (storageDir) recordGroqResponse(storageDir, response, model, data.usage);
    if (!response.ok) {
        if (storageDir) recordGroqError(storageDir, data.error?.message || "Groq HTTP " + response.status, model);
        const error = new Error(data.error?.message || "ИИ-монтажёр вернул HTTP " + response.status);
        error.statusCode = response.status === 429 ? 503 : 502;
        throw error;
    }
    const raw = data.choices?.[0]?.message?.content;
    if (!raw) throw new Error("ИИ не вернул план монтажных изменений.");
    return parseModelJson(raw);
}

async function interpretMontagePrompt(projectPath, note, draft) {
    if (!draft || !Array.isArray(draft.clips) || !draft.clips.length) {
        fail("Сначала подготовьте черновик ролика, чтобы бот мог редактировать его монтаж.");
    }
    const filesDir = path.join(projectPath, "files");
    const fileIndex = readJson(path.join(projectPath, "files-index.json"), {});
    const availableFiles = fs.readdirSync(filesDir, { withFileTypes: true })
        .filter(item => item.isFile() && ["video", "image"].includes(getMediaType(item.name)))
        .map(item => ({ storedName: item.name, originalName: fileLabel(item.name, fileIndex), type: getMediaType(item.name) }));
    const modelPlan = await requestPlan(note, draft.clips, availableFiles, path.resolve(projectPath, "..", ".."));
    const operations = Array.isArray(modelPlan.operations) ? modelPlan.operations.slice(0, 20) : [];
    if (!operations.length) {
        return {
            explanation: String(modelPlan.explanation || "В запросе не нашёл однозначной команды для изменения последовательности клипов.").slice(0, 500),
            draft: JSON.parse(JSON.stringify(draft)),
            changes: [],
            hasChanges: false
        };
    }

    let clips = JSON.parse(JSON.stringify(draft.clips));
    const changes = [];
    for (const operation of operations) {
        const type = String(operation.type || "");
        if (type === "reorder") {
            const from = Number(operation.from) - 1;
            const to = Number(operation.to) - 1;
            if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= clips.length || to >= clips.length) {
                fail("Не удалось определить номера фрагментов для перестановки. Укажите номера от 1 до " + clips.length + ".");
            }
            const [clip] = clips.splice(from, 1);
            clips.splice(to, 0, clip);
            changes.push("Переставить фрагмент " + (from + 1) + " на позицию " + (to + 1));
        } else if (type === "trim") {
            const index = Number(operation.clip) - 1;
            const clip = clips[index];
            const start = Number(operation.start);
            const end = Number(operation.end);
            const low = Number(clip && (clip.sourceStartTime ?? clip.startTime));
            const high = Number(clip && (clip.sourceEndTime ?? clip.endTime));
            if (!clip || !Number.isFinite(start) || !Number.isFinite(end) || start < low || end > high || end - start < 0.3) {
                fail("Обрезка фрагмента " + (Number(operation.clip) || "?") + " выходит за границы исходного материала или слишком короткая.");
            }
            clip.sourceStartTime = low;
            clip.sourceEndTime = high;
            clip.startTime = Number(start.toFixed(3));
            clip.endTime = Number(end.toFixed(3));
            clip.duration = Number((end - start).toFixed(3));
            changes.push("Обрезать фрагмент " + (index + 1) + ": " + start.toFixed(1) + "–" + end.toFixed(1) + " сек.");
        } else if (type === "replace") {
            const index = Number(operation.clip) - 1;
            const clip = clips[index];
            if (!clip) fail("Не найден фрагмент для замены.");
            const requested = String(operation.filename || "").trim();
            const match = availableFiles.find(file => file.storedName === requested) ||
                availableFiles.find(file => file.originalName.toLowerCase() === requested.toLowerCase());
            if (!match) fail("Файл «" + requested + "» не найден среди загруженных исходников проекта. Сначала добавьте его в проект.");
            const oldDuration = Math.max(0.3, Number(clip.endTime) - Number(clip.startTime));
            const sourcePath = path.join(filesDir, match.storedName);
            const isImage = match.type === "image";
            const duration = isImage ? oldDuration : await getDuration(sourcePath);
            const nextDuration = Math.min(oldDuration, duration);
            if (nextDuration < 0.3) fail("Новый исходник слишком короткий для замены этого фрагмента.");
            clip.filename = match.storedName;
            clip.isImage = isImage;
            clip.startTime = 0;
            clip.endTime = Number(nextDuration.toFixed(3));
            clip.duration = Number(nextDuration.toFixed(3));
            clip.sourceStartTime = 0;
            clip.sourceEndTime = Number(duration.toFixed(3));
            changes.push("Заменить фрагмент " + (index + 1) + " на «" + match.originalName + "»");
        } else if (type === "remove") {
            const index = Number(operation.clip) - 1;
            if (!Number.isInteger(index) || index < 0 || index >= clips.length || clips.length <= 1) {
                fail("Нельзя удалить этот фрагмент: проверьте его номер. В ролике должен остаться хотя бы один клип.");
            }
            clips.splice(index, 1);
            changes.push("Удалить фрагмент " + (index + 1));
        } else if (type === "transition") {
            const index = Number(operation.after) - 1;
            const allowed = new Set(["fade", "dissolve", "wipeleft", "slideright", "smoothleft", "fadeblack"]);
            const name = String(operation.name || "dissolve").toLowerCase();
            const duration = Math.max(0.3, Math.min(1.2, Number(operation.duration) || 0.6));
            if (!Number.isInteger(index) || index < 0 || index >= clips.length - 1 || !allowed.has(name)) {
                fail("Не удалось назначить переход. Укажите существующий фрагмент, после которого есть следующий.");
            }
            clips[index].transitionAfter = { name, duration };
            changes.push("Переход после фрагмента " + (index + 1) + ": " + name + " (" + duration.toFixed(1) + " сек.)");
        } else {
            fail("ИИ предложил неизвестный тип монтажной операции. Запрос не применён.");
        }
    }

    clips = clips.map((clip, index) => ({ ...clip, order: index + 1 }));
    if (clips.length > 30) fail("В ролике не может быть больше 30 фрагментов.");
    const totalDuration = clips.reduce((sum, clip) => sum + Number(clip.endTime) - Number(clip.startTime), 0);
    if (totalDuration > 120) fail("Общая длительность ролика превысит ограничение в 2 минуты.");
    for (let i = 0; i < clips.length; i += 1) {
        if (i === clips.length - 1) clips[i].transitionAfter = null;
        if (clips[i].transitionAfter) {
            const transitionDuration = Number(clips[i].transitionAfter.duration);
            const clipDuration = Number(clips[i].endTime) - Number(clips[i].startTime);
            const nextDuration = Number(clips[i + 1].endTime) - Number(clips[i + 1].startTime);
            if (transitionDuration > Math.min(clipDuration, nextDuration) - 0.05) {
                fail("Переход после фрагмента " + (i + 1) + " слишком длинный для соседних клипов. Уменьшите его длительность.");
            }
        }
    }
    const nextDraft = { ...draft, clips, totalDuration: Number(totalDuration.toFixed(2)) };
    return {
        explanation: String(modelPlan.explanation || "Подготовил план монтажных изменений.").slice(0, 500),
        draft: nextDraft,
        changes,
        hasChanges: changes.length > 0
    };
}

module.exports = { interpretMontagePrompt };
