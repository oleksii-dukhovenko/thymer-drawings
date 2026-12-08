const EXCALIDRAW_VERSION = "0.17.6";
const EXCALIDRAW_ASSET_PATH = `https://unpkg.com/@excalidraw/excalidraw@${EXCALIDRAW_VERSION}/dist/`;
const REACT_URL = "https://unpkg.com/react@18.3.1/umd/react.production.min.js";
const REACT_DOM_URL = "https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js";
const EXCALIDRAW_URL = `${EXCALIDRAW_ASSET_PATH}excalidraw.production.min.js`;

const EDITOR_PANEL_TYPE = "excalidraw-editor";
const SCENE_PROPERTY = "Excalidraw file";
const PREVIEW_PROPERTY = "Preview";
const NEW_DRAWING_TITLE = "Untitled drawing";
const SAVE_DELAY_MS = 1500;
const MIN_EDITOR_HEIGHT_PX = 300;
const PANEL_RECORD_STORAGE_PREFIX = "drawings-plugin-panel-record:";

let excalidrawLoading = null;

class Plugin extends CollectionPlugin {

    onLoad() {
        this.recordGuidForNextEditor = null;
        this.editorsByPanelId = new Map();

        this.ui.registerCustomPanelType(EDITOR_PANEL_TYPE, (panel) => this.showEditorInPanel(panel));

        this.addCollectionNavigationButton({
            label: "Draw",
            icon: "ti-pencil",
            tooltip: "Open this drawing in Excalidraw",
            onClick: ({ record, panel }) => this.openEditor(record, panel),
        });

        this.ui.addCommandPaletteCommand({
            label: "Drawings: open in Excalidraw",
            icon: "ti-pencil",
            onSelected: () => this.openEditorForActivePanel(),
        });

        this.events.on("panel.navigated", (event) => this.closeEditorIfGone(event.panel));
        this.events.on("panel.closed", (event) => this.closeEditorIfGone(event.panel));

        this.linesGettingPreview = new Set();
        this.events.on("lineitem.updated", (event) => this.addPreviewIfDrawingLink(event), { collection: "*" });
    }

    onUnload() {
        for (const panelId of [...this.editorsByPanelId.keys()]) {
            this.closeEditor(panelId);
        }
    }

    // ---- Opening the editor ----

    openEditorForActivePanel() {
        const panel = this.ui.getActivePanel();
        const record = panel ? panel.getActiveRecord() : null;
        this.openEditor(record, panel);
    }

    /**
     * - No record given: makes a new drawing first.
     * - Opens the editor in the same panel; Back returns to the record.
     */
    async openEditor(record, panel) {
        const drawing = this.isDrawing(record) ? record : this.createDrawing();
        if (!drawing) {
            this.showError("Could not create a new drawing.");
            return;
        }
        this.recordGuidForNextEditor = drawing.guid;
        const editorPanel = panel || await this.ui.createPanel();
        if (editorPanel) {
            editorPanel.navigateToCustomType(EDITOR_PANEL_TYPE);
        }
    }

    isDrawing(record) {
        return Boolean(record && record.prop(SCENE_PROPERTY));
    }

    createDrawing() {
        const guid = this.collection.createRecord(NEW_DRAWING_TITLE);
        return guid ? this.data.getRecord(guid) : null;
    }

    async showEditorInPanel(panel) {
        this.closeEditor(panel.getId());
        const container = document.createElement("div");
        panel.getElement().replaceChildren(container);
        const record = this.findRecordForPanel(panel);
        if (!record) {
            container.textContent = "Open a drawing from the Drawings collection, then press Draw.";
            return;
        }

        panel.setTitle(record.getName());
        container.innerHTML = this.ui.getSpinnerHtml("Loading Excalidraw");
        try {
            await loadExcalidraw();
            const scene = await readScene(record);
            this.mountEditor(panel, record, scene);
        } catch (error) {
            container.textContent = `Could not open the drawing: ${error.message}`;
        }
    }

    /**
     * - A fresh panel takes the record we just asked for.
     * - After an app reload, it reuses the record saved for that panel.
     */
    findRecordForPanel(panel) {
        const storageKey = PANEL_RECORD_STORAGE_PREFIX + panel.getId();
        const recordGuid = this.recordGuidForNextEditor || readFromStorage(storageKey);
        this.recordGuidForNextEditor = null;
        if (!recordGuid) {
            return null;
        }
        writeToStorage(storageKey, recordGuid);
        return this.data.getRecord(recordGuid);
    }

    mountEditor(panel, record, scene) {
        const container = document.createElement("div");
        container.style.width = "100%";
        // - Keeps Thymer shortcuts from firing while drawing.
        container.addEventListener("keydown", (event) => event.stopPropagation());
        panel.getElement().replaceChildren(container);
        const stopFitting = fitToPanelHeight(container, panel.getElement());

        const saver = new DrawingSaver(this.data, record, scene);
        const root = window.ReactDOM.createRoot(container);
        root.render(window.React.createElement(window.ExcalidrawLib.Excalidraw, {
            initialData: { ...scene, scrollToContent: true },
            theme: this.currentTheme(),
            name: record.getName(),
            onChange: (elements, appState, files) => saver.scheduleSave(elements, appState, files),
        }));
        this.editorsByPanelId.set(panel.getId(), { root, container, saver, stopFitting });
    }

    currentTheme() {
        const appearance = this.ui.getCurrentTheme()?.appearance;
        if (appearance === "auto") {
            return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
        }
        return appearance === "dark" ? "dark" : "light";
    }

    // ---- Closing the editor ----

    /**
     * - Thymer swaps the panel content on navigation.
     * - Waits a tick, then checks our editor is still on the page.
     */
    closeEditorIfGone(panel) {
        const panelId = panel.getId();
        setTimeout(() => {
            const editor = this.editorsByPanelId.get(panelId);
            if (editor && !editor.container.isConnected) {
                this.closeEditor(panelId);
            }
        }, 0);
    }

    closeEditor(panelId) {
        const editor = this.editorsByPanelId.get(panelId);
        if (!editor) {
            return;
        }
        this.editorsByPanelId.delete(panelId);
        editor.saver.saveNow();
        editor.root.unmount();
        editor.stopFitting();
    }

    // ---- Previews in other notes ----

    /**
     * A line holding only a link to a drawing gets the picture under it.
     * - "@Test" picked alone on a line: picture appears below.
     * - "see @Test for details": left alone.
     */
    async addPreviewIfDrawingLink(event) {
        const isOwnEdit = event.source.isLocal && event.hasSegments();
        if (!isOwnEdit) {
            return;
        }
        const drawing = this.drawingLinkedAlone(event.getSegments());
        if (drawing) {
            await this.showPictureUnderLine(event.lineItemGuid, drawing);
        }
    }

    /**
     * - One run per line at a time, so the picture is added once.
     */
    async showPictureUnderLine(lineGuid, drawing) {
        if (this.linesGettingPreview.has(lineGuid)) {
            return;
        }
        this.linesGettingPreview.add(lineGuid);
        try {
            const line = await this.data.getLineItem(lineGuid);
            if (line) {
                await addPreviewUnderLine(line, drawing);
            }
        } finally {
            this.linesGettingPreview.delete(lineGuid);
        }
    }

    drawingLinkedAlone(segments) {
        const linkedGuid = linkedGuidAlone(segments);
        const record = linkedGuid ? this.data.getRecord(linkedGuid) : null;
        return this.isDrawing(record) ? record : null;
    }

    showError(message) {
        this.ui.addToaster({ title: "Drawings", message, dismissible: true, autoDestroyTime: 5000 });
    }
}

/**
 * Saves a drawing into its record a moment after the last edit.
 * - Writes the scene as a real `.excalidraw` file.
 * - Writes a PNG of the drawing to the Preview property.
 */
class DrawingSaver {

    constructor(dataApi, record, initialScene) {
        this.dataApi = dataApi;
        this.record = record;
        this.timer = null;
        this.latestScene = null;
        this.lastSavedJson = initialScene ? sceneToJson(initialScene) : null;
    }

    scheduleSave(elements, appState, files) {
        this.latestScene = { elements, appState, files };
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.saveNow(), SAVE_DELAY_MS);
    }

    async saveNow() {
        clearTimeout(this.timer);
        if (!this.latestScene) {
            return;
        }
        const json = sceneToJson(this.latestScene);
        if (json === this.lastSavedJson) {
            return;
        }
        this.lastSavedJson = json;
        await this.saveSceneFile(json);
        await this.savePreviewImage(this.latestScene);
    }

    async saveSceneFile(json) {
        const fileName = `${this.record.getName()}.excalidraw`;
        const file = new File([json], fileName, { type: "application/json" });
        const blob = await this.dataApi.uploadBlob(file);
        if (blob) {
            this.record.prop(SCENE_PROPERTY).setFileFromBlob(blob);
        }
    }

    async savePreviewImage(scene) {
        const visibleElements = scene.elements.filter((element) => !element.isDeleted);
        if (visibleElements.length === 0) {
            return;
        }
        const png = await window.ExcalidrawLib.exportToBlob({
            elements: visibleElements,
            appState: { ...scene.appState, exportBackground: true, exportWithDarkMode: false },
            files: scene.files,
            mimeType: "image/png",
        });
        const file = new File([png], `${this.record.getName()}.png`, { type: "image/png" });
        const blob = await this.dataApi.uploadBlob(file);
        if (blob) {
            this.record.prop(PREVIEW_PROPERTY).setFileFromBlob(blob);
            await this.updatePreviewsInOtherNotes(blob);
        }
    }

    async updatePreviewsInOtherNotes(blob) {
        const references = await this.record.getBackReferences();
        const lineReferences = references.filter((reference) => reference.kind === "line");
        for (const reference of lineReferences) {
            const line = await this.dataApi.getLineItem(reference.lineItemGuid);
            const isEmbedLine = line && linkedGuidAlone(line.segments) === this.record.guid;
            const preview = isEmbedLine ? await findPreviewUnder(line) : null;
            if (preview) {
                await preview.setBlob(blob);
            }
        }
    }
}

// ---- Preview images ----

async function addPreviewUnderLine(line, drawing) {
    const previewBlob = await drawing.prop(PREVIEW_PROPERTY).fileBlob();
    if (!previewBlob || await findPreviewUnder(line)) {
        return;
    }
    const image = await line.record.createLineItem(line, null, "image", null, null);
    if (image) {
        await image.setBlob(previewBlob);
    }
}

/**
 * - The first image under a link-only line is its preview.
 */
async function findPreviewUnder(line) {
    const recordLines = await line.record.getLineItems(false);
    const isImageUnderLine = (item) => item.parent_guid === line.guid && item.type === "image";
    return recordLines.find(isImageUnderLine) || null;
}

/**
 * - Line is only a link to one page: returns that page's guid.
 * - Anything else on the line: returns null.
 */
function linkedGuidAlone(segments) {
    const visibleSegments = segments.filter((segment) => !isBlankText(segment));
    const onlySegment = visibleSegments.length === 1 ? visibleSegments[0] : null;
    if (!onlySegment || onlySegment.type !== "ref") {
        return null;
    }
    return referencedGuid(onlySegment);
}

function isBlankText(segment) {
    return segment.type === "text" && String(segment.text).trim() === "";
}

/**
 * - A ref holds either "GUID" or { guid: "GUID" }.
 */
function referencedGuid(refSegment) {
    return typeof refSegment.text === "string" ? refSegment.text : refSegment.text?.guid;
}

// ---- Editor size ----

/**
 * Excalidraw needs a fixed height; the panel body gives none.
 * - Panel is 900px tall, body starts 40px down: editor gets 860px.
 * - Follows the panel as it resizes.
 * - Returns a function that stops following and undoes the change.
 */
function fitToPanelHeight(container, panelBody) {
    const panel = panelBody.closest(".panel") || document.documentElement;
    const originalBodyHeight = panelBody.style.height;
    const resize = () => {
        const height = Math.max(spaceBelowTop(panelBody, panel), MIN_EDITOR_HEIGHT_PX);
        panelBody.style.height = `${height}px`;
        container.style.height = `${height}px`;
    };
    const observer = new ResizeObserver(resize);
    observer.observe(panel);
    resize();
    return () => {
        observer.disconnect();
        panelBody.style.height = originalBodyHeight;
    };
}

function spaceBelowTop(panelBody, panel) {
    const bodyTop = panelBody.getBoundingClientRect().top;
    const panelBottom = Math.min(panel.getBoundingClientRect().bottom, window.innerHeight);
    return panelBottom - bodyTop;
}

// ---- Scene file helpers ----

/**
 * - "local" is the format of a saved `.excalidraw` file.
 * - It leaves out scroll and zoom, so panning never triggers a save.
 */
function sceneToJson(scene) {
    return window.ExcalidrawLib.serializeAsJSON(scene.elements, scene.appState || {}, scene.files || {}, "local");
}

async function readScene(record) {
    const blob = await record.prop(SCENE_PROPERTY).fileBlob();
    if (!blob) {
        return null;
    }
    const bytes = await blob.download();
    if (!bytes) {
        throw new Error("the saved file could not be downloaded");
    }
    const savedScene = JSON.parse(new TextDecoder().decode(bytes));
    // - Fills in fields older files lack, so the saved copy matches.
    return window.ExcalidrawLib.restore(savedScene, null, null);
}

// ---- Loading Excalidraw from the CDN ----

function loadExcalidraw() {
    if (!excalidrawLoading) {
        excalidrawLoading = loadExcalidrawScripts().catch((error) => {
            excalidrawLoading = null;
            throw error;
        });
    }
    return excalidrawLoading;
}

async function loadExcalidrawScripts() {
    window.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
    await withAmdLoaderHidden(async () => {
        if (!window.React) await loadScript(REACT_URL);
        if (!window.ReactDOM) await loadScript(REACT_DOM_URL);
        if (!window.ExcalidrawLib) await loadScript(EXCALIDRAW_URL);
    });
}

/**
 * - The scripts register with an AMD loader if the page has one.
 * - Then `window.ExcalidrawLib` never appears. Hiding it avoids that.
 */
async function withAmdLoaderHidden(loadFn) {
    const pageDefine = window.define;
    const pageHasAmdLoader = Boolean(pageDefine && pageDefine.amd);
    if (pageHasAmdLoader) window.define = undefined;
    try {
        await loadFn();
    } finally {
        if (pageHasAmdLoader) window.define = pageDefine;
    }
}

function loadScript(url) {
    return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = url;
        script.onload = resolve;
        script.onerror = () => reject(new Error(`could not load ${url}`));
        document.head.appendChild(script);
    });
}

// ---- Local storage (may be blocked) ----

function readFromStorage(key) {
    try {
        return window.localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeToStorage(key, value) {
    try {
        window.localStorage.setItem(key, value);
    } catch {
        // - Storage blocked: panel forgets its drawing on reload.
    }
}
