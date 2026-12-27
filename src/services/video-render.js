const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { promisify } = require("util");
const { execFile } = require("child_process");
const execFileAsync = promisify(execFile);
const { readSettings } = require("./prompt-editor");
const { readSubtitles, formatSrtTime } = require("./subtitles");

function makeClipSrt(words, clip) {
    const start = Number(clip.startTime);
    const end = Number(clip.endTime);
    const selected = (words || []).filter(word => word.filename === clip.filename && Number(word.end) > start && Number(word.start) < end)
        .map(word => ({ start: Math.max(0, Number(word.start) - start), end: Math.min(end, Number(word.end)) - start, text: String(word.text || "").trim() }))
        .filter(word => word.text && word.end > word.start);
    const groups = [];
    for (let i = 0; i < selected.length; i += 5) {
        const part = selected.slice(i, i + 5);
        if (part.length) groups.push({ start: part[0].start, end: part[part.length - 1].end, text: part.map(item => item.text).join(" ").replace(/\s+/g, " ") });
    }
    return groups.map((item, index) => (index + 1) + "\n" + formatSrtTime(item.start) + " --> " + formatSrtTime(item.end) + "\n" + item.text + "\n").join("\n");
}

function escapeFilterPath(value) {
    return path.resolve(value).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
function toAssColor(value) {
    const hex = String(value || "#FFFFFF").replace("#", "");
    return "&H00" + hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2);
}

function run(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true });
        let stderr = "";
        child.stderr.on("data", chunk => {
            stderr += chunk.toString();
            if (stderr.length > 12000) stderr = stderr.slice(-12000);
        });
        child.on("error", reject);
        child.on("close", code => {
            if (code === 0) return resolve();
            reject(new Error(stderr.trim().split("\n").slice(-5).join(" ") || command + " завершился с кодом " + code));
        });
    });
}

async function hasAudio(filePath) {
    const result = await execFileAsync("ffprobe", [
        "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index",
        "-of", "csv=p=0", filePath
    ], { maxBuffer: 1024 * 1024 });
    return Boolean(result.stdout.trim());
}

function writeStatus(statusPath, state) {
    fs.writeFileSync(statusPath, JSON.stringify(state, null, 2), "utf8");
}

async function renderProject(projectPath, projectId, onProgress = () => {}) {
    const analysisDir = path.join(projectPath, "analysis");
    const draftPath = path.join(analysisDir, "draft.json");
    if (!fs.existsSync(draftPath)) {
        const error = new Error("Сначала подготовьте черновик ролика.");
        error.statusCode = 400;
        throw error;
    }

    const draft = JSON.parse(fs.readFileSync(draftPath, "utf8"));
    const editor = readSettings(projectPath);
    const subtitleData = readSubtitles(projectPath);
    const subtitlesEnabled = draft.subtitlesEnabled !== false;
    const rawClips = (draft.clips || []).filter(clip =>
        clip && typeof clip.filename === "string" &&
        path.basename(clip.filename) === clip.filename &&
        Number.isFinite(Number(clip.startTime)) &&
        Number.isFinite(Number(clip.endTime)) &&
        Number(clip.startTime) >= 0 &&
        Number(clip.endTime) > Number(clip.startTime)
    );
    const clips = [];
    const seenClips = new Set();
    for (const clip of rawClips) {
        const key = clip.filename + "|" + Number(clip.startTime) + "|" + Number(clip.endTime);
        if (!seenClips.has(key)) {
            seenClips.add(key);
            clips.push(clip);
        }
    }
    if (!clips.length) {
        const error = new Error("В черновике нет подходящих фрагментов.");
        error.statusCode = 400;
        throw error;
    }
    if (clips.length > 30) {
        const error = new Error("В одном ролике можно использовать не более 30 фрагментов.");
        error.statusCode = 400;
        throw error;
    }
    const requestedDuration = clips.reduce((sum, clip) =>
        sum + Number(clip.endTime) - Number(clip.startTime), 0);
    const renderedDuration = Number((requestedDuration - clips.slice(0, -1).reduce((sum, clip) =>
        sum + (clip.transitionAfter ? Math.max(0.3, Math.min(1.2, Number(clip.transitionAfter.duration) || 0.6)) : 0), 0)).toFixed(3));
    if (requestedDuration > 120) {
        const error = new Error("Длительность ролика не должна превышать 2 минуты.");
        error.statusCode = 400;
        throw error;
    }

    const filesDir = path.join(projectPath, "files");
    for (const clip of clips) {
        const source = path.join(filesDir, clip.filename);
        if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
            const error = new Error("Не найден исходный файл: " + clip.filename);
            error.statusCode = 400;
            throw error;
        }
    }

    let musicPath = null;
    if (draft.musicFilename) {
        if (path.basename(draft.musicFilename) !== draft.musicFilename) {
            throw new Error("Некорректное имя фоновой аудиодорожки.");
        }
        musicPath = path.join(filesDir, draft.musicFilename);
        if (!fs.existsSync(musicPath) || !fs.statSync(musicPath).isFile() || !(await hasAudio(musicPath))) {
            throw new Error("Не удалось прочитать выбранный аудиофайл.");
        }
    }

    const renderDir = path.join(projectPath, "renders");
    fs.mkdirSync(renderDir, { recursive: true });
    const jobId = Date.now().toString(36);
    const tempDir = path.join(analysisDir, "render-temp-" + jobId);
    fs.mkdirSync(tempDir, { recursive: true });
    const outputName = "video-" + new Date().toISOString().replace(/[:.]/g, "-") + ".mp4";
    const outputPath = path.join(renderDir, outputName);
    const listPath = path.join(tempDir, "concat.txt");
    const segmentPaths = [];
    const titlePath = path.join(tempDir, "title.txt");
    if (editor.captions.enabled && editor.captions.text.trim()) {
        fs.writeFileSync(titlePath, editor.captions.text.replace(/[\r\n]+/g, " ").slice(0, 180), "utf8");
    }

    try {
        for (let index = 0; index < clips.length; index += 1) {
            const clip = clips[index];
            const duration = Number((Number(clip.endTime) - Number(clip.startTime)).toFixed(3));
            if (duration < 0.3 || duration > 120) continue;
            const sourcePath = path.join(filesDir, clip.filename);
            const segmentPath = path.join(tempDir, "segment-" + String(index + 1).padStart(3, "0") + ".mp4");
            const audio = clip.isImage ? false : await hasAudio(sourcePath);
            const args = ["-hide_banner", "-loglevel", "error"];
            if (clip.isImage) {
                args.push("-loop", "1", "-framerate", "30", "-i", sourcePath);
            } else {
                args.push("-ss", String(Number(clip.startTime)), "-i", sourcePath);
            }
            if (!audio) {
                args.push("-f", "lavfi", "-t", String(duration), "-i",
                    "anullsrc=channel_layout=stereo:sample_rate=48000");
            }
            const filters = [
                "scale=1280:720:force_original_aspect_ratio=decrease",
                "pad=1280:720:(ow-iw)/2:(oh-ih)/2",
                "fps=30",
                "setsar=1"
            ];
            const effect = editor.effects;
            if (effect.brightness !== 0 || effect.contrast !== 1 || effect.saturation !== 1) {
                filters.push("eq=brightness=" + effect.brightness + ":contrast=" + effect.contrast + ":saturation=" + effect.saturation);
            }
            if (effect.warmth !== 0) {
                const warm = Number((effect.warmth * 0.18).toFixed(3));
                filters.push("colorbalance=rs=" + warm + ":bs=" + (-warm));
            }
            if (effect.blur > 0) filters.push("gblur=sigma=" + Number(effect.blur.toFixed(2)));
            if (effect.vignette > 0) filters.push("vignette=PI/" + Number((4 + (1 - effect.vignette) * 4).toFixed(2)));
            if (editor.captions.enabled && editor.captions.text.trim()) {
                const escapedTitlePath = titlePath.split(path.sep).join("/").replace(/^([A-Za-z]):/, "$1\\:");
                const fontFamily = editor.captions.fontFamily === "Georgia" ? "serif"
                    : editor.captions.fontFamily === "Courier New" ? "monospace" : "sans-serif";
                const color = editor.captions.color.slice(1);
                const outline = editor.captions.outlineColor.slice(1);
                const y = editor.captions.position === "top" ? "h*0.08"
                    : editor.captions.position === "center" ? "(h-text_h)/2" : "h*0.82-text_h/2";
                const alpha = editor.captions.animation === "fade" ? ":alpha='if(lt(t,0.65),t/0.65,1)'" : "";
                filters.push("drawtext=textfile='" + escapedTitlePath + "':fontcolor=0x" + color +
                    ":font=\x27" + fontFamily + "\x27:fontsize=" + editor.captions.fontSize + ":borderw=" + editor.captions.outlineWidth +
                    ":bordercolor=0x" + outline + alpha + ":x=(w-text_w)/2:y=" + y);
            }
            if (subtitlesEnabled && subtitleData && Array.isArray(subtitleData.words)) {
                const srt = makeClipSrt(subtitleData.words, clip);
                if (srt) {
                    const subtitlePath = path.join(tempDir, "subtitles-" + String(index + 1).padStart(3, "0") + ".srt");
                    fs.writeFileSync(subtitlePath, srt, "utf8");
                    const subtitleFile = escapeFilterPath(subtitlePath);
                    const captionStyle = editor.captions;
                    const fontName = captionStyle.fontFamily === "Courier New" ? "Courier New" : captionStyle.fontFamily;
                    const alignment = captionStyle.position === "top" ? 8 : captionStyle.position === "center" ? 5 : 2;
                    const fontSize = Math.max(14, Math.round(captionStyle.fontSize * 0.62));
                    const outlineWidth = Math.max(1, Math.min(6, captionStyle.outlineWidth));
                    filters.push("subtitles=filename='" + subtitleFile + "':force_style='FontName=" + fontName +
                        ",FontSize=" + fontSize + ",PrimaryColour=" + toAssColor(captionStyle.color) +
                        ",OutlineColour=" + toAssColor(captionStyle.outlineColor) +
                        ",BorderStyle=1,Outline=" + outlineWidth + ",Shadow=1,Alignment=" + alignment + ",MarginV=34'");
                }
            }
            filters.push("format=yuv420p");
            const audioFilters = [
                "aresample=48000",
                "aformat=sample_fmts=fltp:channel_layouts=stereo",
                "apad",
                "atrim=duration=" + duration
            ];
            args.push(
                "-map", "0:v:0",
                "-map", audio ? "0:a:0" : "1:a:0",
                "-vf", filters.join(","),
                "-af", audioFilters.join(","),
                "-t", String(duration),
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart", "-y", segmentPath
            );
            await run("ffmpeg", args);
            segmentPaths.push(segmentPath);
            onProgress({
                progress: Math.min(82, 10 + Math.round(((index + 1) / clips.length) * 70)),
                message: "Подготавливаем фрагмент " + (index + 1) + " из " + clips.length
            });
        }

        if (!segmentPaths.length) {
            throw new Error("Не удалось подготовить ни одного фрагмента.");
        }

        onProgress({ progress: 88, message: "Соединяем фрагменты и применяем переходы…" });
        const joinedPath = path.join(tempDir, "joined.mp4");
        const hasTransitions = clips.slice(0, -1).some(clip => clip.transitionAfter && clip.transitionAfter.name);
        if (!hasTransitions) {
            const concatText = segmentPaths.map(file =>
                "file '" + file.replace(/\\/g, "/").replace(/'/g, "'\\''") + "'"
            ).join("\n");
            fs.writeFileSync(listPath, concatText, "utf8");
            await run("ffmpeg", [
                "-hide_banner", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", listPath,
                "-c", "copy", "-movflags", "+faststart", "-y", joinedPath
            ]);
        } else {
            const args = ["-hide_banner", "-loglevel", "error"];
            for (const segment of segmentPaths) args.push("-i", segment);
            const graph = [];
            let videoLabel = "0:v";
            let audioLabel = "0:a";
            let elapsed = Number(clips[0].endTime) - Number(clips[0].startTime);
            for (let index = 1; index < segmentPaths.length; index += 1) {
                const transition = clips[index - 1].transitionAfter;
                const outputVideo = "v" + index;
                const outputAudio = "a" + index;
                if (transition && transition.name) {
                    const duration = Math.max(0.3, Math.min(1.2, Number(transition.duration) || 0.6));
                    const name = ["fade", "dissolve", "wipeleft", "slideright", "smoothleft", "fadeblack"].includes(transition.name)
                        ? transition.name : "dissolve";
                    const offset = Math.max(0, elapsed - duration);
                    graph.push("[" + videoLabel + "][" + index + ":v]xfade=transition=" + name +
                        ":duration=" + duration.toFixed(3) + ":offset=" + offset.toFixed(3) + "[" + outputVideo + "]");
                    graph.push("[" + audioLabel + "][" + index + ":a]acrossfade=d=" + duration.toFixed(3) +
                        ":c1=tri:c2=tri[" + outputAudio + "]");
                    elapsed += Number(clips[index].endTime) - Number(clips[index].startTime) - duration;
                } else {
                    graph.push("[" + videoLabel + "][" + index + ":v]concat=n=2:v=1:a=0[" + outputVideo + "]");
                    graph.push("[" + audioLabel + "][" + index + ":a]concat=n=2:v=0:a=1[" + outputAudio + "]");
                    elapsed += Number(clips[index].endTime) - Number(clips[index].startTime);
                }
                videoLabel = outputVideo;
                audioLabel = outputAudio;
            }
            args.push("-filter_complex", graph.join(";"), "-map", "[" + videoLabel + "]", "-map", "[" + audioLabel + "]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart", "-y", joinedPath);
            await run("ffmpeg", args);
        }

        onProgress({ progress: 94, message: musicPath ? "Смешиваем голос и фоновую музыку…" : "Финальная обработка звука…" });
        const sourceAudioFilters = [];
        if (editor.audio.noiseReduction) sourceAudioFilters.push("afftdn=nr=12:nf=-45");
        if (editor.audio.voiceEnhance) {
            sourceAudioFilters.push("highpass=f=75", "equalizer=f=250:t=q:w=1:g=-2", "equalizer=f=3200:t=q:w=1:g=2", "acompressor=threshold=-18dB:ratio=2:attack=20:release=250");
        }
        const masterAudioFilters = [];
        if (editor.audio.normalize) masterAudioFilters.push("loudnorm=I=-16:TP=-1.5:LRA=11");
        if (editor.audio.fadeIn && renderedDuration > 0.8) masterAudioFilters.push("afade=t=in:st=0:d=0.8");
        if (editor.audio.fadeOut && renderedDuration > 1) masterAudioFilters.push("afade=t=out:st=" + Math.max(0, renderedDuration - 1).toFixed(2) + ":d=1");
        const audioFilters = ["volume=" + editor.audio.originalVolume, ...sourceAudioFilters, ...masterAudioFilters];

        if (musicPath) {
            const originalChain = ["volume=" + editor.audio.originalVolume, ...sourceAudioFilters].join(",");
            const graph = [
                "[0:a]" + originalChain + (editor.audio.ducking ? ",asplit=2[original][voicekey]" : "[original]"),
                "[1:a]volume=" + editor.audio.musicVolume + ",aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[music]"
            ];
            if (editor.audio.ducking) {
                graph.push("[music][voicekey]sidechaincompress=threshold=0.035:ratio=8:attack=25:release=280[ducked]");
                graph.push("[original][ducked]amix=inputs=2:duration=first:dropout_transition=2[mixed]");
            } else {
                graph.push("[original][music]amix=inputs=2:duration=first:dropout_transition=2[mixed]");
            }
            graph.push("[mixed]" + (masterAudioFilters.length ? masterAudioFilters.join(",") : "anull") + "[aout]");
            await run("ffmpeg", [
                "-hide_banner", "-loglevel", "error",
                "-i", joinedPath,
                "-stream_loop", "-1", "-i", musicPath,
                "-filter_complex", graph.join(";"),
                "-map", "0:v:0", "-map", "[aout]",
                "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                "-shortest", "-movflags", "+faststart", "-y", outputPath
            ]);
        } else if (audioFilters.length) {
            await run("ffmpeg", [
                "-hide_banner", "-loglevel", "error",
                "-i", joinedPath,
                "-map", "0:v:0", "-map", "0:a:0",
                "-af", audioFilters.join(","),
                "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart", "-y", outputPath
            ]);
        } else {
            await fs.promises.copyFile(joinedPath, outputPath);
        }

        const result = {
            status: "completed",
            progress: 100,
            message: "Видео готово",
            projectId,
            filename: outputName,
            url: "/api/projects/" + projectId + "/rendered",
            size: fs.statSync(outputPath).size,
            completedAt: new Date().toISOString(),
            duration: Number(renderedDuration.toFixed(2))
        };
        writeStatus(path.join(analysisDir, "render-status.json"), result);
        onProgress(result);
        return result;
    } catch (error) {
        const failed = {
            status: "error",
            progress: 0,
            message: error.message || "Не удалось собрать видео",
            projectId,
            updatedAt: new Date().toISOString()
        };
        writeStatus(path.join(analysisDir, "render-status.json"), failed);
        throw error;
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

module.exports = { renderProject, makeClipSrt };
