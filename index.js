const MODULE_ID = 'presetPromptTranslator';
const FALLBACK_PREFIX = 'ppt:preset:';
const SESSION_KEY = 'ppt:api-key:session';
const LOCAL_KEY = 'ppt:api-key:local';

const DEFAULT_INSTRUCTION = `Translate the supplied prompt faithfully into the requested language.
Preserve every placeholder, macro, XML/HTML tag, variable, code token, and formatting marker exactly.
Do not summarize, censor, explain, or add commentary.
Return only the translated prompt.`;

const DEFAULT_SETTINGS = {
    engine: 'google',
    targetLanguage: 'ko',
    autoExpand: true,
    apiType: 'openai',
    apiUrl: 'https://api.openai.com/v1',
    apiModel: '',
    apiInstruction: DEFAULT_INSTRUCTION,
    rememberKey: false,
};

let context;
let settings;
let observer;
let storeCache = null;
let storePresetName = '';
let bulkRunning = false;
let renderTimer = 0;

function toast(type, message) {
    const fn = globalThis.toastr?.[type];
    if (typeof fn === 'function') fn(message, '프롬프트 번역기');
    else console[type === 'error' ? 'error' : 'log'](`[프롬프트 번역기] ${message}`);
}

function debounceRender(delay = 80) {
    clearTimeout(renderTimer);
    renderTimer = window.setTimeout(() => injectPromptManagerUI().catch(console.error), delay);
}

function currentPrompts() {
    return Array.isArray(context?.chatCompletionSettings?.prompts)
        ? context.chatCompletionSettings.prompts
        : [];
}

function promptById(id) {
    return currentPrompts().find(prompt => String(prompt?.identifier) === String(id)) || null;
}

function currentPresetName() {
    try {
        return context.getPresetManager()?.getSelectedPresetName?.() || '현재 프리셋';
    } catch {
        return '현재 프리셋';
    }
}

function freshStore() {
    return { version: 1, items: {}, updatedAt: Date.now() };
}

function isStore(value) {
    return value && typeof value === 'object' && value.items && typeof value.items === 'object';
}

async function loadStore(force = false) {
    const presetName = currentPresetName();
    if (!force && storeCache && storePresetName === presetName) return storeCache;

    let loaded = null;
    try {
        loaded = await globalThis.SillyTavern?.libs?.localforage?.getItem(FALLBACK_PREFIX + presetName);
    } catch (error) {
        console.warn('[프롬프트 번역기] 브라우저 저장 데이터 읽기 실패', error);
    }

    if (!isStore(loaded)) {
        try {
            const fallback = localStorage.getItem(FALLBACK_PREFIX + presetName);
            loaded = fallback ? JSON.parse(fallback) : null;
        } catch (error) {
            console.warn('[프롬프트 번역기] 로컬 저장 데이터 읽기 실패', error);
        }
    }

    storeCache = isStore(loaded) ? loaded : freshStore();
    storePresetName = presetName;
    return storeCache;
}

async function saveStore() {
    if (!storeCache) await loadStore();
    storeCache.updatedAt = Date.now();
    const presetName = currentPresetName();

    try {
        const localforage = globalThis.SillyTavern?.libs?.localforage;
        if (localforage?.setItem) {
            await localforage.setItem(FALLBACK_PREFIX + presetName, storeCache);
        } else {
            localStorage.setItem(FALLBACK_PREFIX + presetName, JSON.stringify(storeCache));
        }
    } catch (error) {
        console.warn('[프롬프트 번역기] 브라우저 저장 실패', error);
        throw error;
    }
}

function hashText(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function getApiKey() {
    return sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(LOCAL_KEY) || '';
}

function setApiKey(value) {
    if (value) sessionStorage.setItem(SESSION_KEY, value);
    else sessionStorage.removeItem(SESSION_KEY);

    if (settings.rememberKey && value) localStorage.setItem(LOCAL_KEY, value);
    else localStorage.removeItem(LOCAL_KEY);
}

function protectTokens(text) {
    const values = [];
    const patterns = [
        /```[\s\S]*?```/g,
        /{{[\s\S]*?}}/g,
        /<\/?[A-Za-z][^>]*>/g,
        /\$\{[^}]+}/g,
        /\{\d+}/g,
        /%[A-Za-z_][A-Za-z0-9_]*%/g,
    ];

    let protectedText = text;
    for (const pattern of patterns) {
        protectedText = protectedText.replace(pattern, match => {
            const index = values.push(match) - 1;
            return `__PPT_TOKEN_${String(index).padStart(5, '0')}__`;
        });
    }

    return {
        text: protectedText,
        restore(translated) {
            return translated.replace(/__PPT_TOKEN_(\d{5})__/g, (whole, index) => values[Number(index)] ?? whole);
        },
    };
}

function splitText(text, maxLength = 4200) {
    if (text.length <= maxLength) return [text];
    const chunks = [];
    let remaining = text;

    while (remaining.length > maxLength) {
        let cut = remaining.lastIndexOf('\n\n', maxLength);
        if (cut < maxLength * 0.5) cut = remaining.lastIndexOf('\n', maxLength);
        if (cut < maxLength * 0.5) cut = remaining.lastIndexOf(' ', maxLength);
        if (cut < maxLength * 0.5) cut = maxLength;
        chunks.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut);
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

async function translateWithGoogle(text, targetLanguage) {
    const chunks = splitText(text);
    const output = [];
    for (const chunk of chunks) {
        const response = await fetch('/api/translate/google', {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({ text: chunk, lang: targetLanguage }),
        });
        if (!response.ok) throw new Error(`Google 번역 실패 (${response.status})`);
        output.push(await response.text());
    }
    return output.join('');
}

function normalizedApiUrl(type, rawUrl, model) {
    const base = rawUrl.trim().replace(/\/+$/, '');
    if (type === 'gemini') {
        if (/\:generateContent(?:\?|$)/.test(base)) return base;
        return `${base}/models/${encodeURIComponent(model)}:generateContent`;
    }
    if (/\/chat\/completions$/.test(base)) return base;
    return `${base}/chat/completions`;
}

async function translateWithApi(text, targetLanguage) {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('별도 API 키를 먼저 입력해 주세요.');
    if (!settings.apiUrl?.trim()) throw new Error('API 주소를 입력해 주세요.');
    if (!settings.apiModel?.trim()) throw new Error('모델명을 입력해 주세요.');

    const languageName = {
        ko: 'Korean', en: 'English', ja: 'Japanese',
        'zh-CN': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese',
    }[targetLanguage] || targetLanguage;
    const instruction = `${settings.apiInstruction || DEFAULT_INSTRUCTION}\nTarget language: ${languageName}`;
    const url = normalizedApiUrl(settings.apiType, settings.apiUrl, settings.apiModel);
    let response;

    if (settings.apiType === 'gemini') {
        const geminiUrl = new URL(url);
        geminiUrl.searchParams.set('key', apiKey);
        response = await fetch(geminiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: instruction }] },
                contents: [{ role: 'user', parts: [{ text }] }],
                generationConfig: { temperature: 0 },
            }),
        });
    } else {
        response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: settings.apiModel,
                temperature: 0,
                messages: [
                    { role: 'system', content: instruction },
                    { role: 'user', content: text },
                ],
            }),
        });
    }

    if (!response.ok) {
        const details = (await response.text()).slice(0, 500);
        throw new Error(`AI API 오류 (${response.status})${details ? `: ${details}` : ''}`);
    }

    const data = await response.json();
    const result = settings.apiType === 'gemini'
        ? data?.candidates?.[0]?.content?.parts?.map(part => part?.text || '').join('')
        : data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text;
    if (!result || typeof result !== 'string') throw new Error('API 응답에서 번역문을 찾지 못했습니다.');
    return result.trim();
}

async function translateText(text, engine = settings.engine) {
    const protectedValue = protectTokens(text);
    const translated = engine === 'api'
        ? await translateWithApi(protectedValue.text, settings.targetLanguage)
        : await translateWithGoogle(protectedValue.text, settings.targetLanguage);
    return protectedValue.restore(translated);
}

async function translatePrompt(prompt, engine, { quiet = false } = {}) {
    const content = String(prompt?.content || '');
    if (!content.trim()) throw new Error('번역할 내용이 없는 프롬프트입니다.');

    const translation = await translateText(content, engine);
    const store = await loadStore();
    store.items[String(prompt.identifier)] = {
        translation,
        sourceHash: hashText(content),
        engine,
        targetLanguage: settings.targetLanguage,
        updatedAt: Date.now(),
    };
    await saveStore();
    if (!quiet) toast('success', `‘${prompt.name || '프롬프트'}’ 번역을 저장했습니다.`);
    return translation;
}

function button(label, className = '') {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = `menu_button ${className}`.trim();
    element.textContent = label;
    return element;
}

function textBlock(title, text, extra = '') {
    const card = document.createElement('section');
    card.className = 'ppt-card';
    const heading = document.createElement('div');
    heading.className = 'ppt-card-title';
    const label = document.createElement('span');
    label.textContent = title;
    heading.append(label);
    if (extra) {
        const status = document.createElement('small');
        status.className = extra.includes('달라') ? 'ppt-stale' : 'ppt-ok';
        status.textContent = extra;
        heading.append(status);
    }
    const pre = document.createElement('pre');
    pre.className = 'ppt-text';
    pre.textContent = text;
    card.append(heading, pre);
    return card;
}

async function createTranslationPanel(prompt, record) {
    const details = document.createElement('details');
    details.className = 'ppt-inline-translation';
    details.dataset.promptId = String(prompt.identifier);
    details.open = Boolean(record && settings.autoExpand);

    const stale = record && record.sourceHash !== hashText(String(prompt.content || ''));
    const summary = document.createElement('summary');
    summary.textContent = record
        ? `원문 + 번역문${stale ? ' · 원문 수정됨' : ''}`
        : '원문 + 번역문 · 아직 번역 없음';
    if (stale) summary.classList.add('ppt-stale');

    const pair = document.createElement('div');
    pair.className = 'ppt-pair';
    pair.append(
        textBlock('원문', String(prompt.content || '')),
        textBlock('번역문', record?.translation || '아직 저장된 번역이 없습니다.', stale ? '원문과 달라요' : (record ? '저장됨' : '')),
    );

    const actions = document.createElement('div');
    actions.className = 'ppt-card-actions';
    const translateButton = button(record ? '다시 번역' : '번역');
    translateButton.addEventListener('click', async event => {
        event.stopPropagation();
        details.classList.add('ppt-busy');
        translateButton.textContent = '번역 중…';
        try {
            await translatePrompt(prompt, settings.engine);
            await refreshPromptPanels();
        } catch (error) {
            toast('error', error.message || String(error));
        } finally {
            details.classList.remove('ppt-busy');
            translateButton.textContent = record ? '다시 번역' : '번역';
        }
    });
    actions.append(translateButton);

    if (record) {
        const copyButton = button('번역 복사');
        copyButton.addEventListener('click', async event => {
            event.stopPropagation();
            await navigator.clipboard.writeText(record.translation);
            toast('success', '번역문을 복사했습니다.');
        });
        const deleteButton = button('번역 삭제', 'caution');
        deleteButton.addEventListener('click', async event => {
            event.stopPropagation();
            const store = await loadStore();
            delete store.items[String(prompt.identifier)];
            await saveStore();
            await refreshPromptPanels();
        });
        actions.append(copyButton, deleteButton);
    }

    details.append(summary, pair, actions);
    return details;
}

async function refreshPromptPanels() {
    const store = await loadStore(true);
    const rows = document.querySelectorAll('#completion_prompt_manager_list .completion_prompt_manager_prompt[data-pm-identifier]');
    for (const row of rows) {
        const id = row.dataset.pmIdentifier;
        const prompt = promptById(id);
        if (!prompt || typeof prompt.content !== 'string' || !prompt.content.trim()) continue;
        row.querySelector('.ppt-inline-translation')?.remove();
        row.append(await createTranslationPanel(prompt, store.items[String(id)]));
    }
    renderEditPanel().catch(console.error);
}

function makeToolbar() {
    const toolbar = document.createElement('div');
    toolbar.id = 'ppt-toolbar';
    toolbar.className = 'ppt-toolbar';

    const engine = document.createElement('select');
    engine.className = 'text_pole';
    engine.innerHTML = '<option value="google">Google 번역 · 키 없음</option><option value="api">별도 AI API</option>';
    engine.value = settings.engine;
    engine.title = '번역 방식';
    engine.addEventListener('change', () => {
        settings.engine = engine.value;
        saveSettings();
        syncSettingsInputs();
    });

    const allButton = button('전체 번역');
    allButton.id = 'ppt-translate-all';
    allButton.addEventListener('click', () => translateAll(allButton));

    const expandButton = button('모두 펼치기');
    expandButton.addEventListener('click', () => {
        document.querySelectorAll('.ppt-inline-translation').forEach(item => { item.open = true; });
    });

    const collapseButton = button('모두 접기');
    collapseButton.addEventListener('click', () => {
        document.querySelectorAll('.ppt-inline-translation').forEach(item => { item.open = false; });
    });

    const clearButton = button('현재 프리셋 번역 삭제', 'caution');
    clearButton.addEventListener('click', async () => {
        if (!confirm(`‘${currentPresetName()}’에 저장된 번역을 모두 삭제할까요?`)) return;
        storeCache = freshStore();
        storePresetName = currentPresetName();
        await saveStore();
        await refreshPromptPanels();
        toast('success', '현재 프리셋의 번역을 모두 삭제했습니다.');
    });

    toolbar.append(engine, allButton, expandButton, collapseButton, clearButton);
    return toolbar;
}

async function translateAll(allButton) {
    if (bulkRunning) return;
    const prompts = [...document.querySelectorAll('#completion_prompt_manager_list .completion_prompt_manager_prompt[data-pm-identifier]')]
        .map(row => promptById(row.dataset.pmIdentifier))
        .filter(prompt => prompt && typeof prompt.content === 'string' && prompt.content.trim());
    if (!prompts.length) {
        toast('warning', '번역할 프롬프트가 없습니다.');
        return;
    }

    bulkRunning = true;
    allButton.classList.add('ppt-busy');
    let success = 0;
    const failures = [];
    try {
        for (let index = 0; index < prompts.length; index += 1) {
            allButton.textContent = `번역 중 ${index + 1}/${prompts.length}`;
            try {
                await translatePrompt(prompts[index], settings.engine, { quiet: true });
                success += 1;
            } catch (error) {
                failures.push(`${prompts[index].name || prompts[index].identifier}: ${error.message || error}`);
                if (settings.engine === 'api' && /키|401|403/.test(error.message || '')) break;
            }
        }
    } finally {
        bulkRunning = false;
        allButton.classList.remove('ppt-busy');
        allButton.textContent = '전체 번역';
        await refreshPromptPanels();
    }

    if (failures.length) {
        console.warn('[프롬프트 번역기] 전체 번역 실패 목록', failures);
        toast('warning', `${success}개 완료, ${failures.length}개 실패했습니다. 자세한 내용은 콘솔에 있습니다.`);
    } else {
        toast('success', `${success}개 프롬프트를 모두 번역했습니다.`);
    }
}

async function injectPromptManagerUI() {
    const manager = document.getElementById('completion_prompt_manager');
    if (!manager) return;

    if (!manager.querySelector('#ppt-toolbar')) {
        const header = manager.querySelector('.completion_prompt_manager_header');
        if (header) header.insertAdjacentElement('afterend', makeToolbar());
        else manager.prepend(makeToolbar());
    }

    const store = await loadStore();
    const rows = manager.querySelectorAll('#completion_prompt_manager_list .completion_prompt_manager_prompt[data-pm-identifier]');
    for (const row of rows) {
        const id = row.dataset.pmIdentifier;
        const prompt = promptById(id);
        if (!prompt || typeof prompt.content !== 'string' || !prompt.content.trim()) continue;

        const controls = row.querySelector('.prompt_manager_prompt_controls');
        if (controls && !controls.querySelector('.ppt-translate-action')) {
            const action = document.createElement('span');
            action.className = 'ppt-translate-action fa-solid fa-language';
            action.title = '이 프롬프트 번역';
            action.addEventListener('click', async event => {
                event.preventDefault();
                event.stopPropagation();
                action.classList.add('ppt-busy');
                try {
                    await translatePrompt(prompt, settings.engine);
                    await refreshPromptPanels();
                } catch (error) {
                    toast('error', error.message || String(error));
                } finally {
                    action.classList.remove('ppt-busy');
                }
            });
            controls.prepend(action);
        }

        if (!row.querySelector('.ppt-inline-translation')) {
            row.append(await createTranslationPanel(prompt, store.items[String(id)]));
        }
    }
}

async function renderEditPanel() {
    const source = document.getElementById('completion_prompt_manager_popup_entry_form_prompt');
    if (!source || !source.offsetParent) return;
    const saveButton = document.getElementById('completion_prompt_manager_popup_entry_form_save');
    const promptId = saveButton?.dataset?.pmPrompt;
    if (!promptId) return;

    let panel = document.getElementById('ppt-edit-panel');
    if (!panel) {
        panel = document.createElement('section');
        panel.id = 'ppt-edit-panel';
        panel.className = 'ppt-edit-panel';
        source.insertAdjacentElement('afterend', panel);
    }

    const store = await loadStore();
    const record = store.items[String(promptId)];
    const stale = record && record.sourceHash !== hashText(source.value);
    panel.replaceChildren();

    const head = document.createElement('div');
    head.className = 'ppt-edit-head';
    const title = document.createElement('b');
    title.textContent = '번역문';
    const status = document.createElement('small');
    status.className = stale ? 'ppt-stale' : 'ppt-ok';
    status.textContent = stale ? '원문이 번역 당시와 달라요' : (record ? '저장됨' : '아직 번역 없음');
    head.append(title, status);

    const translationArea = document.createElement('textarea');
    translationArea.className = 'text_pole';
    translationArea.placeholder = '번역 버튼을 누르면 여기에 표시됩니다. 직접 수정해서 저장할 수도 있어요.';
    translationArea.value = record?.translation || '';

    const actions = document.createElement('div');
    actions.className = 'ppt-edit-actions';
    const translateButton = button(record ? '다시 번역' : '번역');
    translateButton.addEventListener('click', async event => {
        event.preventDefault();
        const livePrompt = promptById(promptId);
        const prompt = {
            identifier: promptId,
            name: livePrompt?.name || '새 프롬프트',
            content: source.value,
        };
        panel.classList.add('ppt-busy');
        try {
            translationArea.value = await translatePrompt(prompt, settings.engine);
            await renderEditPanel();
        } catch (error) {
            toast('error', error.message || String(error));
        } finally {
            panel.classList.remove('ppt-busy');
        }
    });

    const manualSaveButton = button('수정한 번역 저장');
    manualSaveButton.addEventListener('click', async event => {
        event.preventDefault();
        if (!translationArea.value.trim()) {
            toast('warning', '저장할 번역문이 없습니다.');
            return;
        }
        const latestStore = await loadStore();
        latestStore.items[String(promptId)] = {
            translation: translationArea.value,
            sourceHash: hashText(source.value),
            engine: 'manual',
            targetLanguage: settings.targetLanguage,
            updatedAt: Date.now(),
        };
        await saveStore();
        toast('success', '수정한 번역문을 저장했습니다.');
        await refreshPromptPanels();
    });

    const copyButton = button('번역 복사');
    copyButton.addEventListener('click', async event => {
        event.preventDefault();
        await navigator.clipboard.writeText(translationArea.value);
        toast('success', '번역문을 복사했습니다.');
    });

    actions.append(translateButton, manualSaveButton, copyButton);
    panel.append(head, translationArea, actions);
}

function saveSettings() {
    context.extensionSettings[MODULE_ID] = settings;
    context.saveSettingsDebounced();
}

function syncSettingsInputs() {
    const root = document.getElementById('ppt-settings');
    if (!root) return;
    root.querySelector('#ppt-default-engine').value = settings.engine;
    root.querySelector('#ppt-target-language').value = settings.targetLanguage;
    root.querySelector('#ppt-auto-expand').checked = settings.autoExpand;
    root.querySelector('#ppt-api-type').value = settings.apiType;
    root.querySelector('#ppt-api-url').value = settings.apiUrl;
    root.querySelector('#ppt-api-model').value = settings.apiModel;
    root.querySelector('#ppt-api-instruction').value = settings.apiInstruction;
    root.querySelector('#ppt-remember-key').checked = settings.rememberKey;
    root.querySelector('#ppt-api-key').value = getApiKey();
    root.querySelector('.ppt-api-settings').style.display = settings.engine === 'api' ? '' : 'none';
}

function bindSettings() {
    const root = document.getElementById('ppt-settings');
    if (!root) return;

    const bind = (selector, eventName, handler) => {
        root.querySelector(selector)?.addEventListener(eventName, handler);
    };
    bind('#ppt-default-engine', 'change', event => {
        settings.engine = event.target.value;
        saveSettings();
        syncSettingsInputs();
        debounceRender();
    });
    bind('#ppt-target-language', 'change', event => {
        settings.targetLanguage = event.target.value;
        saveSettings();
    });
    bind('#ppt-auto-expand', 'change', event => {
        settings.autoExpand = event.target.checked;
        saveSettings();
    });
    bind('#ppt-api-type', 'change', event => {
        settings.apiType = event.target.value;
        if (settings.apiType === 'gemini' && settings.apiUrl === DEFAULT_SETTINGS.apiUrl) {
            settings.apiUrl = 'https://generativelanguage.googleapis.com/v1beta';
        }
        saveSettings();
        syncSettingsInputs();
    });
    bind('#ppt-api-url', 'change', event => { settings.apiUrl = event.target.value.trim(); saveSettings(); });
    bind('#ppt-api-model', 'change', event => { settings.apiModel = event.target.value.trim(); saveSettings(); });
    bind('#ppt-api-instruction', 'change', event => { settings.apiInstruction = event.target.value; saveSettings(); });
    bind('#ppt-remember-key', 'change', event => {
        settings.rememberKey = event.target.checked;
        saveSettings();
        setApiKey(root.querySelector('#ppt-api-key').value.trim());
    });
    bind('#ppt-api-key', 'input', event => setApiKey(event.target.value.trim()));
    bind('#ppt-clear-key', 'click', () => {
        sessionStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(LOCAL_KEY);
        root.querySelector('#ppt-api-key').value = '';
        toast('success', '저장된 API 키를 삭제했습니다.');
    });
    bind('#ppt-test-api', 'click', async event => {
        const buttonElement = event.currentTarget;
        buttonElement.classList.add('ppt-busy');
        buttonElement.textContent = '시험 중…';
        try {
            const result = await translateWithApi('Hello, this is a connection test.', 'ko');
            toast('success', `연결 성공: ${result.slice(0, 80)}`);
        } catch (error) {
            toast('error', error.message || String(error));
        } finally {
            buttonElement.classList.remove('ppt-busy');
            buttonElement.textContent = 'API 연결 시험';
        }
    });

    syncSettingsInputs();
}

async function injectSettings() {
    if (document.getElementById('ppt-settings')) return;
    const target = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!target) return;
    const response = await fetch(new URL('./settings.html', import.meta.url));
    if (!response.ok) throw new Error('번역기 설정 화면을 불러오지 못했습니다.');
    target.insertAdjacentHTML('beforeend', await response.text());
    bindSettings();
}

function watchPromptManager() {
    const manager = document.getElementById('completion_prompt_manager');
    if (!manager) {
        window.setTimeout(watchPromptManager, 500);
        return;
    }
    observer?.disconnect();
    observer = new MutationObserver(() => debounceRender());
    observer.observe(manager, { childList: true, subtree: true });
    debounceRender(0);

    document.addEventListener('click', event => {
        if (event.target.closest?.('.prompt-manager-edit-action')) window.setTimeout(() => renderEditPanel(), 60);
    }, true);
    document.getElementById('completion_prompt_manager_popup_entry_form_prompt')?.addEventListener('input', () => {
        window.setTimeout(() => renderEditPanel(), 30);
    });
}

function handlePresetChanged() {
    storeCache = null;
    storePresetName = '';
    window.setTimeout(() => {
        debounceRender(0);
        renderEditPanel().catch(console.error);
    }, 80);
}

export async function init() {
    context = globalThis.SillyTavern.getContext();
    const saved = context.extensionSettings[MODULE_ID] || {};
    settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    context.extensionSettings[MODULE_ID] = settings;

    if (!settings.rememberKey) localStorage.removeItem(LOCAL_KEY);
    await injectSettings();
    watchPromptManager();

    context.eventSource.on(context.eventTypes.OAI_PRESET_CHANGED_AFTER, handlePresetChanged);
    context.eventSource.on(context.eventTypes.PRESET_CHANGED, handlePresetChanged);
    context.eventSource.on(context.eventTypes.MAIN_API_CHANGED, handlePresetChanged);

    console.log('[프리셋 프롬프트 번역기] v1.0.0 활성화');
}
