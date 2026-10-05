const MODULE_ID = 'presetPromptTranslator';
const FALLBACK_PREFIX = 'ppt:preset:';

const TRANSLATION_INSTRUCTION = `Translate the supplied prompt faithfully into the requested language.
Preserve every placeholder, macro, XML/HTML tag, variable, code token, and formatting marker exactly.
Do not summarize, censor, explain, or add commentary.
Return only the translated prompt.`;

const DEFAULT_SETTINGS = {
    engine: 'profile',
    targetLanguage: 'ko',
    autoExpand: true,
    connectionProfileId: '',
    vertexAuthMode: 'inherit',
};

let context;
let settings;
let observer;
let storeCache = null;
let storePresetName = '';
let renderTimer = 0;
let activeJob = null;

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
    return Array.isArray(context?.chatCompletionSettings?.prompts) ? context.chatCompletionSettings.prompts : [];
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
        if (localforage?.setItem) await localforage.setItem(FALLBACK_PREFIX + presetName, storeCache);
        else localStorage.setItem(FALLBACK_PREFIX + presetName, JSON.stringify(storeCache));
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

function languageName(code) {
    return { ko: 'Korean', en: 'English', ja: 'Japanese', 'zh-CN': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese' }[code] || code;
}

function supportedProfiles() {
    try {
        return context.ConnectionManagerRequestService?.getSupportedProfiles?.() || [];
    } catch (error) {
        console.warn('[프롬프트 번역기] 연결 프로필 목록을 읽지 못했습니다.', error);
        return [];
    }
}

function selectedProfile() {
    return supportedProfiles().find(profile => profile.id === settings.connectionProfileId) || null;
}

function isVertexProfile(profile = selectedProfile()) {
    if (!profile) return false;
    const source = context.CONNECT_API_MAP?.[profile.api]?.source;
    return source === 'vertexai' || profile.api === 'vertexai';
}

async function translateWithGoogle(text, targetLanguage, signal) {
    const chunks = splitText(text);
    const output = [];
    for (const chunk of chunks) {
        if (signal?.aborted) throw new DOMException('번역이 취소되었습니다.', 'AbortError');
        const response = await fetch('/api/translate/google', {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({ text: chunk, lang: targetLanguage }),
            signal,
        });
        if (!response.ok) throw new Error(`Google 번역 실패 (${response.status})`);
        output.push(await response.text());
    }
    return output.join('');
}

async function translateWithProfile(text, targetLanguage, signal) {
    const service = context.ConnectionManagerRequestService;
    if (!service?.sendRequest) {
        throw new Error('이 SillyTavern 버전에서는 연결 프로필 요청을 사용할 수 없습니다. SillyTavern을 업데이트해 주세요.');
    }
    const profile = selectedProfile();
    if (!profile) throw new Error('확장 설정에서 사용할 연결 프로필을 선택해 주세요.');

    const messages = [
        { role: 'system', content: `${TRANSLATION_INSTRUCTION}\nTarget language: ${languageName(targetLanguage)}` },
        { role: 'user', content: text },
    ];
    const maxTokens = Math.max(2048, Math.min(32768, Math.ceil(text.length * 1.5)));
    const overridePayload = { temperature: 0 };
    if (isVertexProfile(profile) && ['express', 'full'].includes(settings.vertexAuthMode)) {
        overridePayload.vertexai_auth_mode = settings.vertexAuthMode;
    }
    const response = await service.sendRequest(
        profile.id,
        messages,
        maxTokens,
        { stream: false, signal, extractData: true, includePreset: true, includeInstruct: true },
        overridePayload,
    );
    const result = response?.content;
    if (!result || typeof result !== 'string') throw new Error('연결 프로필 응답에서 번역문을 찾지 못했습니다.');
    return result.trim();
}

async function translateText(text, engine, signal) {
    const protectedValue = protectTokens(text);
    const translated = engine === 'google'
        ? await translateWithGoogle(protectedValue.text, settings.targetLanguage, signal)
        : await translateWithProfile(protectedValue.text, settings.targetLanguage, signal);
    return protectedValue.restore(translated);
}

function isAbortError(error, signal) {
    if (signal?.aborted || error?.name === 'AbortError') return true;
    return Boolean(error?.cause && isAbortError(error.cause, signal));
}

function syncJobUI() {
    const running = Boolean(activeJob);
    document.querySelectorAll('[data-ppt-translate-trigger]').forEach(element => {
        element.toggleAttribute('disabled', running);
        element.classList.toggle('ppt-disabled', running);
    });
    document.querySelectorAll('[data-ppt-cancel]').forEach(element => {
        element.toggleAttribute('disabled', !running);
        element.classList.toggle('ppt-active-cancel', running);
    });
}

function beginJob(label) {
    if (activeJob) throw new Error('다른 번역이 진행 중입니다. 먼저 취소하거나 완료될 때까지 기다려 주세요.');
    const job = { label, controller: new AbortController() };
    activeJob = job;
    syncJobUI();
    return job;
}

function endJob(job) {
    if (activeJob === job) activeJob = null;
    syncJobUI();
}

function cancelActiveJob() {
    if (!activeJob) return;
    activeJob.controller.abort();
    toast('info', '번역 요청을 취소하는 중입니다.');
}

async function translatePrompt(prompt, engine, signal, { quiet = false } = {}) {
    const content = String(prompt?.content || '');
    if (!content.trim()) throw new Error('번역할 내용이 없는 프롬프트입니다.');
    const translation = await translateText(content, engine, signal);
    if (signal?.aborted) throw new DOMException('번역이 취소되었습니다.', 'AbortError');
    const store = await loadStore();
    store.items[String(prompt.identifier)] = {
        translation,
        sourceHash: hashText(content),
        engine,
        connectionProfileId: engine === 'profile' ? settings.connectionProfileId : '',
        targetLanguage: settings.targetLanguage,
        updatedAt: Date.now(),
    };
    await saveStore();
    if (!quiet) toast('success', `‘${prompt.name || '프롬프트'}’ 번역을 저장했습니다.`);
    return translation;
}

async function runSingleTranslation(prompt) {
    const job = beginJob('개별 번역');
    try {
        return await translatePrompt(prompt, settings.engine, job.controller.signal);
    } catch (error) {
        if (isAbortError(error, job.controller.signal)) {
            toast('info', '번역을 취소했습니다.');
            return null;
        }
        throw error;
    } finally {
        endJob(job);
    }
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
    summary.textContent = record ? `원문 + 번역문${stale ? ' · 원문 수정됨' : ''}` : '원문 + 번역문 · 아직 번역 없음';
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
    translateButton.dataset.pptTranslateTrigger = 'true';
    translateButton.addEventListener('click', async event => {
        event.stopPropagation();
        details.classList.add('ppt-busy-visual');
        try {
            const result = await runSingleTranslation(prompt);
            if (result !== null) await refreshPromptPanels();
        } catch (error) {
            toast('error', error.message || String(error));
        } finally {
            details.classList.remove('ppt-busy-visual');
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
    syncJobUI();
    renderEditPanel().catch(console.error);
}

function makeToolbar() {
    const toolbar = document.createElement('div');
    toolbar.id = 'ppt-toolbar';
    toolbar.className = 'ppt-toolbar';
    const allButton = button('전체 번역');
    allButton.id = 'ppt-translate-all';
    allButton.dataset.pptTranslateTrigger = 'true';
    allButton.addEventListener('click', () => translateAll(allButton));
    const cancelButton = button('번역 취소', 'ppt-cancel-button');
    cancelButton.dataset.pptCancel = 'true';
    cancelButton.disabled = true;
    cancelButton.addEventListener('click', cancelActiveJob);
    const expandButton = button('모두 펼치기');
    expandButton.addEventListener('click', () => document.querySelectorAll('.ppt-inline-translation').forEach(item => { item.open = true; }));
    const collapseButton = button('모두 접기');
    collapseButton.addEventListener('click', () => document.querySelectorAll('.ppt-inline-translation').forEach(item => { item.open = false; }));
    const clearButton = button('번역 기록 삭제', 'caution');
    clearButton.addEventListener('click', async () => {
        if (!confirm(`‘${currentPresetName()}’에 저장된 번역을 모두 삭제할까요?`)) return;
        storeCache = freshStore();
        storePresetName = currentPresetName();
        await saveStore();
        await refreshPromptPanels();
        toast('success', '현재 프리셋의 번역을 모두 삭제했습니다.');
    });
    toolbar.append(allButton, cancelButton, expandButton, collapseButton, clearButton);
    return toolbar;
}

async function translateAll(allButton) {
    if (activeJob) return;
    const prompts = [...document.querySelectorAll('#completion_prompt_manager_list .completion_prompt_manager_prompt[data-pm-identifier]')]
        .map(row => promptById(row.dataset.pmIdentifier))
        .filter(prompt => prompt && typeof prompt.content === 'string' && prompt.content.trim());
    if (!prompts.length) {
        toast('warning', '번역할 프롬프트가 없습니다.');
        return;
    }

    const job = beginJob('전체 번역');
    allButton.classList.add('ppt-busy-visual');
    let success = 0;
    let cancelled = false;
    const failures = [];
    try {
        for (let index = 0; index < prompts.length; index += 1) {
            if (job.controller.signal.aborted) {
                cancelled = true;
                break;
            }
            allButton.textContent = `번역 중 ${index + 1}/${prompts.length}`;
            try {
                await translatePrompt(prompts[index], settings.engine, job.controller.signal, { quiet: true });
                success += 1;
            } catch (error) {
                if (isAbortError(error, job.controller.signal)) {
                    cancelled = true;
                    break;
                }
                failures.push(`${prompts[index].name || prompts[index].identifier}: ${error.message || error}`);
                if (/프로필|401|403|연결/.test(error.message || '')) break;
            }
        }
    } finally {
        endJob(job);
        allButton.classList.remove('ppt-busy-visual');
        allButton.textContent = '전체 번역';
        await refreshPromptPanels();
    }

    if (cancelled) toast('info', `번역을 취소했습니다. 취소 전까지 ${success}개가 저장되었습니다.`);
    else if (failures.length) {
        console.warn('[프롬프트 번역기] 전체 번역 실패 목록', failures);
        toast('warning', `${success}개 완료, ${failures.length}개 실패했습니다. 자세한 내용은 콘솔에 있습니다.`);
    } else toast('success', `${success}개 프롬프트를 모두 번역했습니다.`);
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
            action.dataset.pptTranslateTrigger = 'true';
            action.addEventListener('click', async event => {
                event.preventDefault();
                event.stopPropagation();
                action.classList.add('ppt-busy-visual');
                try {
                    const result = await runSingleTranslation(prompt);
                    if (result !== null) await refreshPromptPanels();
                } catch (error) {
                    toast('error', error.message || String(error));
                } finally {
                    action.classList.remove('ppt-busy-visual');
                }
            });
            controls.prepend(action);
        }
        if (!row.querySelector('.ppt-inline-translation')) row.append(await createTranslationPanel(prompt, store.items[String(id)]));
    }
    syncJobUI();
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
    translateButton.dataset.pptTranslateTrigger = 'true';
    translateButton.addEventListener('click', async event => {
        event.preventDefault();
        const livePrompt = promptById(promptId);
        const prompt = { identifier: promptId, name: livePrompt?.name || '프롬프트', content: source.value };
        panel.classList.add('ppt-busy-visual');
        try {
            const result = await runSingleTranslation(prompt);
            if (result !== null) {
                translationArea.value = result;
                await renderEditPanel();
            }
        } catch (error) {
            toast('error', error.message || String(error));
        } finally {
            panel.classList.remove('ppt-busy-visual');
        }
    });
    const cancelButton = button('번역 취소', 'ppt-cancel-button');
    cancelButton.dataset.pptCancel = 'true';
    cancelButton.disabled = !activeJob;
    cancelButton.addEventListener('click', event => {
        event.preventDefault();
        cancelActiveJob();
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
            connectionProfileId: '',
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
    actions.append(translateButton, cancelButton, manualSaveButton, copyButton);
    panel.append(head, translationArea, actions);
    syncJobUI();
}

function saveSettings() {
    context.extensionSettings[MODULE_ID] = settings;
    context.saveSettingsDebounced();
}

function refreshProfileOptions() {
    const root = document.getElementById('ppt-settings');
    const select = root?.querySelector('#ppt-connection-profile');
    if (!select) return;
    const profiles = supportedProfiles().slice().sort((a, b) => a.name.localeCompare(b.name));
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = profiles.length ? '연결 프로필 선택' : '사용 가능한 연결 프로필 없음';
    select.append(placeholder);
    for (const profile of profiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name;
        select.append(option);
    }
    if (!profiles.some(profile => profile.id === settings.connectionProfileId)) {
        const activeId = context.extensionSettings?.connectionManager?.selectedProfile;
        settings.connectionProfileId = profiles.some(profile => profile.id === activeId) ? activeId : '';
        saveSettings();
    }
    select.value = settings.connectionProfileId;
    const note = root.querySelector('#ppt-profile-note');
    if (note) {
        note.textContent = profiles.length
            ? '백그라운드 요청만 보내며 채팅에는 메시지를 추가하지 않습니다.'
            : '연결 관리자에서 Chat Completion 또는 Text Completion 프로필을 먼저 만들어 주세요.';
    }
    syncVertexAuthModeUI();
}

function syncVertexAuthModeUI() {
    const root = document.getElementById('ppt-settings');
    if (!root) return;
    const section = root.querySelector('.ppt-vertex-settings');
    const select = root.querySelector('#ppt-vertex-auth-mode');
    if (section) section.hidden = settings.engine !== 'profile' || !isVertexProfile();
    if (select) select.value = settings.vertexAuthMode;
}

function syncSettingsInputs() {
    const root = document.getElementById('ppt-settings');
    if (!root) return;
    root.querySelector('#ppt-default-engine').value = settings.engine;
    root.querySelector('#ppt-target-language').value = settings.targetLanguage;
    root.querySelector('#ppt-auto-expand').checked = settings.autoExpand;
    root.querySelector('.ppt-profile-settings').hidden = settings.engine !== 'profile';
    refreshProfileOptions();
}

function bindSettings() {
    const root = document.getElementById('ppt-settings');
    if (!root) return;
    const bind = (selector, eventName, handler) => root.querySelector(selector)?.addEventListener(eventName, handler);
    bind('#ppt-default-engine', 'change', event => {
        settings.engine = event.target.value;
        saveSettings();
        syncSettingsInputs();
    });
    bind('#ppt-target-language', 'change', event => {
        settings.targetLanguage = event.target.value;
        saveSettings();
    });
    bind('#ppt-auto-expand', 'change', event => {
        settings.autoExpand = event.target.checked;
        saveSettings();
    });
    bind('#ppt-connection-profile', 'change', event => {
        settings.connectionProfileId = event.target.value;
        saveSettings();
        syncVertexAuthModeUI();
    });
    bind('#ppt-vertex-auth-mode', 'change', event => {
        settings.vertexAuthMode = event.target.value;
        saveSettings();
    });
    bind('#ppt-refresh-profiles', 'click', () => {
        refreshProfileOptions();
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
    cancelActiveJob();
    storeCache = null;
    storePresetName = '';
    window.setTimeout(() => {
        debounceRender(0);
        renderEditPanel().catch(console.error);
    }, 80);
}

function bindProfileEvents() {
    const refresh = () => window.setTimeout(() => refreshProfileOptions(), 0);
    context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_CREATED, refresh);
    context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_UPDATED, refresh);
    context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_DELETED, refresh);
    context.eventSource.on(context.eventTypes.CONNECTION_PROFILE_LOADED, refresh);
}

export async function init() {
    context = globalThis.SillyTavern.getContext();
    const saved = context.extensionSettings[MODULE_ID] || {};
    settings = {
        engine: saved.engine === 'google' ? 'google' : DEFAULT_SETTINGS.engine,
        targetLanguage: saved.targetLanguage || DEFAULT_SETTINGS.targetLanguage,
        autoExpand: saved.autoExpand ?? DEFAULT_SETTINGS.autoExpand,
        connectionProfileId: saved.connectionProfileId || DEFAULT_SETTINGS.connectionProfileId,
        vertexAuthMode: ['inherit', 'express', 'full'].includes(saved.vertexAuthMode)
            ? saved.vertexAuthMode
            : DEFAULT_SETTINGS.vertexAuthMode,
    };
    context.extensionSettings[MODULE_ID] = settings;
    sessionStorage.removeItem('ppt:api-key:session');
    localStorage.removeItem('ppt:api-key:local');
    bindProfileEvents();
    await injectSettings();
    watchPromptManager();
    context.eventSource.on(context.eventTypes.OAI_PRESET_CHANGED_AFTER, handlePresetChanged);
    context.eventSource.on(context.eventTypes.PRESET_CHANGED, handlePresetChanged);
    context.eventSource.on(context.eventTypes.MAIN_API_CHANGED, handlePresetChanged);
    console.log('[프리셋 프롬프트 번역기] v1.2.0 활성화');
}
