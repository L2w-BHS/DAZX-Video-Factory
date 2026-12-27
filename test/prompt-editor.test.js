const test = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_SETTINGS, normalizeSettings } = require("../src/services/prompt-editor");

test("editor settings have safe defaults", () => {
    const settings = normalizeSettings({});
    assert.equal(settings.captions.enabled, false);
    assert.equal(settings.captions.fontSize, 38);
    assert.equal(settings.captions.fontFamily, "Arial");
    assert.equal(settings.captions.animation, "none");
    assert.equal(settings.effects.contrast, 1);
    assert.equal(settings.audio.musicVolume, 0.16);
    assert.equal(settings.audio.normalize, true);
    assert.equal(settings.audio.ducking, true);
    assert.equal(settings.audio.noiseReduction, false);
});

test("editor settings clamp model output to supported ranges", () => {
    const settings = normalizeSettings({
        captions: { enabled: true, text: "Hello", fontSize: 500, fontFamily: "Comic Sans", animation: "zoom", color: "red", position: "outside", outlineWidth: -10 },
        effects: { brightness: 9, contrast: 0.1, saturation: 8, blur: 40, vignette: -1, warmth: 7 },
        audio: { originalVolume: 10, musicVolume: -2, fadeOut: true }
    });
    assert.equal(settings.captions.enabled, true);
    assert.equal(settings.captions.fontSize, 88);
    assert.equal(settings.captions.fontFamily, "Arial");
    assert.equal(settings.captions.animation, "none");
    assert.equal(settings.captions.color, "#FFFFFF");
    assert.equal(settings.captions.position, "bottom");
    assert.equal(settings.captions.outlineWidth, 0);
    assert.equal(settings.effects.brightness, 0.3);
    assert.equal(settings.effects.contrast, 0.5);
    assert.equal(settings.effects.saturation, 2);
    assert.equal(settings.effects.blur, 8);
    assert.equal(settings.effects.vignette, 0);
    assert.equal(settings.effects.warmth, 1);
    assert.equal(settings.audio.originalVolume, 2);
    assert.equal(settings.audio.musicVolume, 0);
    assert.equal(settings.audio.fadeOut, true);
    assert.equal(settings.audio.fadeIn, false);
    assert.equal(settings.audio.normalize, true);
    assert.equal(settings.audio.voiceEnhance, false);
});

test("editor settings ignore unknown properties and limit title length", () => {
    const settings = normalizeSettings({
        captions: { text: "x".repeat(250), arbitraryCommand: "rm -rf /" },
        arbitrary: { dangerous: true }
    });
    assert.equal(settings.captions.text.length, 180);
    assert.equal(Object.hasOwn(settings, "arbitrary"), false);
    assert.equal(Object.hasOwn(settings.captions, "arbitraryCommand"), false);
    assert.equal(DEFAULT_SETTINGS.captions.enabled, false);
});
