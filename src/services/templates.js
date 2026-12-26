const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { normalizeSettings, DEFAULT_SETTINGS } = require("./prompt-editor");

const BUILT_INS = [
    { id: "clean", name: "Чистый минимализм", description: "Нейтральная картинка и спокойный звук.", settings: DEFAULT_SETTINGS },
    { id: "cinematic", name: "Кинематографичный", description: "Тёплый тон, контраст и лёгкая виньетка.", settings: { ...DEFAULT_SETTINGS, effects: { ...DEFAULT_SETTINGS.effects, contrast: 1.12, saturation: 1.08, warmth: 0.22, vignette: 0.35 }, audio: { ...DEFAULT_SETTINGS.audio, musicVolume: 0.2, fadeOut: true } } },
    { id: "social", name: "Социальные сети", description: "Яркая картинка и выразительный титр.", settings: { ...DEFAULT_SETTINGS, captions: { ...DEFAULT_SETTINGS.captions, enabled: true, text: "Ваш заголовок", fontFamily: "Impact", fontSize: 48, outlineWidth: 4 }, effects: { ...DEFAULT_SETTINGS.effects, contrast: 1.08, saturation: 1.18 }, audio: { ...DEFAULT_SETTINGS.audio, musicVolume: 0.18 } } },
    { id: "soft", name: "Мягкая история", description: "Мягкие цвета и плавное появление текста.", settings: { ...DEFAULT_SETTINGS, captions: { ...DEFAULT_SETTINGS.captions, enabled: true, text: "Ваша история", animation: "fade", position: "bottom" }, effects: { ...DEFAULT_SETTINGS.effects, contrast: 0.96, saturation: 0.9, warmth: 0.12 }, audio: { ...DEFAULT_SETTINGS.audio, musicVolume: 0.14, fadeOut: true } } }
];

function templateFile(storageDir) {
    return path.join(storageDir, "templates.json");
}
function readTemplates(storageDir) {
    const filename = templateFile(storageDir);
    let custom = [];
    if (fs.existsSync(filename)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filename, "utf8"));
            custom = Array.isArray(parsed) ? parsed : [];
        } catch (_) {}
    }
    return [...BUILT_INS, ...custom].map(item => ({
        ...item,
        settings: normalizeSettings(item.settings || {})
    }));
}
function writeCustom(storageDir, items) {
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(templateFile(storageDir), JSON.stringify(items, null, 2), "utf8");
}
function createTemplate(storageDir, input) {
    const name = String(input.name || "").trim().slice(0, 60);
    if (!name) throw new Error("Укажите название шаблона.");
    const items = readTemplates(storageDir).filter(item => !BUILT_INS.some(built => built.id === item.id));
    const item = {
        id: crypto.randomUUID(),
        name,
        description: String(input.description || "").trim().slice(0, 180),
        settings: normalizeSettings(input.settings || {}),
        createdAt: new Date().toISOString()
    };
    items.push(item);
    writeCustom(storageDir, items);
    return item;
}
function updateTemplate(storageDir, id, input) {
    const items = readTemplates(storageDir).filter(item => !BUILT_INS.some(built => built.id === item.id));
    const index = items.findIndex(item => item.id === id);
    if (index < 0) return null;
    items[index] = {
        ...items[index],
        name: String(input.name || items[index].name).trim().slice(0, 60),
        description: String(input.description ?? items[index].description).trim().slice(0, 180),
        settings: normalizeSettings(input.settings || items[index].settings),
        updatedAt: new Date().toISOString()
    };
    writeCustom(storageDir, items);
    return items[index];
}
function deleteTemplate(storageDir, id) {
    if (BUILT_INS.some(item => item.id === id)) return false;
    const items = readTemplates(storageDir).filter(item => !BUILT_INS.some(built => built.id === item.id));
    const next = items.filter(item => item.id !== id);
    if (next.length === items.length) return false;
    writeCustom(storageDir, next);
    return true;
}
module.exports = { BUILT_INS, readTemplates, createTemplate, updateTemplate, deleteTemplate };
