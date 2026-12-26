const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
    getOrCreateDefaultWorkspace,
    createStyle,
    learnFromRevision,
    createProjectFromClient
} = require("../src/services/client-workspaces");
const { readSettings } = require("../src/services/prompt-editor");

test("creates one persistent default workspace", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-workspace-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const first = getOrCreateDefaultWorkspace(root);
    const second = getOrCreateDefaultWorkspace(root);
    assert.equal(first.id, second.id);
    assert.equal(first.name, "Моё рабочее пространство");
    assert.ok(fs.existsSync(path.join(root, "workspace.json")));
    for (const folder of ["materials", "training", "styles", "projects"]) {
        assert.ok(fs.existsSync(path.join(root, "clients", first.id, folder)));
    }
});

test("copies source media into a project and applies the explicitly selected style", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dazx-workspace-project-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const projects = path.join(root, "projects");
    fs.mkdirSync(projects, { recursive: true });
    const workspace = getOrCreateDefaultWorkspace(root);
    const materials = path.join(root, "clients", workspace.id, "materials");
    fs.writeFileSync(path.join(materials, "source-video.mp4"), "fake video");
    fs.writeFileSync(path.join(materials, "music.mp3"), "fake audio");

    const style = createStyle(root, workspace.id, {
        name: "Тёплый тревел",
        settings: {
            effects: { warmth: 0.3, contrast: 1.1 },
            audio: { musicVolume: 0.2 }
        }
    });
    const project = createProjectFromClient(root, projects, workspace.id, { styleId: style.id });
    assert.equal(project.styleId, style.id);
    assert.equal(project.styleProfile.name, style.name);
    assert.equal(project.files.length, 2);
    const projectPath = path.join(projects, project.id);
    const selection = JSON.parse(fs.readFileSync(path.join(projectPath, "media-selection.json"), "utf8"));
    assert.equal(selection.length, 1);
    const settings = readSettings(projectPath);
    assert.equal(settings.effects.warmth, 0.3);
    assert.equal(settings.effects.contrast, 1.1);
    assert.equal(learnFromRevision(root, project, "Сделай первые кадры быстрее."), true);
    const updatedWorkspace = getOrCreateDefaultWorkspace(root);
    const updatedStyle = updatedWorkspace.styles.find(item => item.id === style.id);
    assert.equal(updatedStyle.feedback.length, 1);
    assert.match(updatedStyle.feedback[0].note, /быстрее/);

    const plainProject = createProjectFromClient(root, projects, workspace.id, { styleId: null });
    assert.equal(plainProject.styleId, null);
    assert.equal(readSettings(path.join(projects, plainProject.id)).effects.warmth, 0);
});
