/**
 * Парсер тегов генерации изображений и сборка итогового промпта.
 *
 * Теги двух форматов:
 *   NEW:    <img|video data-iig-instruction='{...}' src="...">
 *   LEGACY: [IMG:GEN:{...}]
 *
 * Также здесь:
 *   - работа с `message.mes` / `message.extra.extblocks` / swipe_info
 *   - блок <STYLE:...> и сборка финального промпта с референс-блоком
 *   - сериализация инструкций (для апгрейда legacy → new и для persist)
 */

import {
    getSettings,
    getActiveStyle,
    getMatchingLorebooks,
    normalizeGroupName,
    iigLog,
} from './settings.js';
import {
    checkFileExists,
    escapeRegex,
    normalizeStoredImagePath,
    sanitizeForHtml,
    sanitizeForSingleQuotedAttribute,
} from './utils.js';

// ----- Shared message-text helpers -----

export function getMessageRenderText(message, settings = getSettings()) {
    if (!message) return '';
    if (settings.externalBlocks && message.extra?.display_text) {
        return message.extra.display_text;
    }
    return message.mes || '';
}

export function messageHasImageInstructions(message, settings = getSettings()) {
    const hasMarker = text => typeof text === 'string'
        && (text.includes('data-iig-instruction=') || text.includes('[IMG:GEN:'));
    return hasMarker(message?.mes) || Boolean(settings.externalBlocks && hasMarker(message?.extra?.extblocks));
}

export async function parseMessageImageTags(message, options = {}) {
    const settings = options.settings || getSettings();
    const tags = [];

    const mainTags = await parseImageTags(message?.mes || '', options);
    tags.push(...mainTags.map(tag => ({ ...tag, sourceKey: 'mes' })));

    if (settings.externalBlocks && message?.extra?.extblocks) {
        const extTags = await parseImageTags(message.extra.extblocks, options);
        tags.push(...extTags.map(tag => ({ ...tag, sourceKey: 'extblocks' })));
    }

    return tags;
}

export function replaceTagInMessageSource(message, tag, replacement) {
    if (!message || !tag) return;

    if (tag.sourceKey === 'extblocks') {
        if (!message.extra) message.extra = {};
        message.extra.extblocks = (message.extra.extblocks || '').replace(tag.fullMatch, replacement);

        const swipeId = message.swipe_id;
        if (swipeId !== undefined && message.swipe_info?.[swipeId]?.extra?.extblocks) {
            message.swipe_info[swipeId].extra.extblocks =
                message.swipe_info[swipeId].extra.extblocks.replace(tag.fullMatch, replacement);
        }

        if (message.extra.display_text) {
            message.extra.display_text = message.extra.display_text.replace(tag.fullMatch, replacement);
        }
        return;
    }

    message.mes = (message.mes || '').replace(tag.fullMatch, replacement);
    if (message.extra?.display_text) {
        message.extra.display_text = message.extra.display_text.replace(tag.fullMatch, replacement);
    }
}

// Gallery discovery reads saved variants; prompt context uses only the active reply.
export function getGalleryImageUrls(message) {
    const texts = new Set([message?.mes, message?.extra?.display_text, message?.extra?.extblocks]);
    if (Array.isArray(message?.swipes)) for (const text of message.swipes) texts.add(text);
    if (Array.isArray(message?.swipe_info)) for (const swipe of message.swipe_info) {
        texts.add(swipe?.extra?.display_text);
        texts.add(swipe?.extra?.extblocks);
    }
    return [...texts].filter(text => typeof text === 'string').flatMap(extractGeneratedImageUrlsFromText);
}

export function extractGeneratedImageUrlsFromText(text) {
    const urls = [];
    const seen = new Set();
    const rawText = String(text || '');

    const legacyMatches = Array.from(rawText.matchAll(/\[IMG:✓:([^\]]+)\]/g));
    for (let i = legacyMatches.length - 1; i >= 0; i--) {
        const src = String(legacyMatches[i][1] || '').trim();
        if (!src || seen.has(src)) continue;
        seen.add(src);
        urls.push(src);
    }

    if (!rawText.includes('<img')) {
        return urls;
    }

    const template = document.createElement('template');
    template.innerHTML = rawText;
    const imageNodes = Array.from(
        template.content.querySelectorAll('img[data-iig-instruction], video[data-iig-instruction]')
    ).reverse();
    for (const node of imageNodes) {
        const src = String(node.getAttribute('src') || '').trim();
        if (
            !src ||
            src.startsWith('data:') ||
            src.includes('[IMG:') ||
            src.includes('[VID:') ||
            src.endsWith('/error.svg') ||
            src.endsWith('/stopped.svg') ||
            seen.has(src)
        ) {
            continue;
        }
        seen.add(src);
        urls.push(src);
    }

    return urls;
}

// ----- Trigger-name matching (используется в references.js) -----

export function normalizeReferenceTriggerText(text) {
    return String(text || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

export function promptContainsReferenceName(prompt, name) {
    const normalizedPrompt = normalizeReferenceTriggerText(prompt);
    const normalizedName = normalizeReferenceTriggerText(name);

    if (!normalizedPrompt || !normalizedName) {
        return false;
    }

    const pattern = escapeRegex(normalizedName).replace(/\s+/g, '\\s+');
    try {
        const regex = new RegExp(`(^|[^\\p{L}\\p{N}_])${pattern}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
        return regex.test(normalizedPrompt);
    } catch (_error) {
        return normalizedPrompt.includes(normalizedName);
    }
}

export function parseReferenceAliases(name) {
    return String(name || '')
        .split(',')
        .map((alias) => normalizeReferenceTriggerText(alias))
        .filter(Boolean);
}

/**
 * Проверяет, матчится ли primary-ключ в prompt с учётом regex-режима.
 * Возвращает детали: `null` если не матч, иначе `{ kind, detail }`.
 *
 * В regex-режиме `name` интерпретируется как строка JS-regex: поддерживаются
 * `/pattern/flags` и просто `pattern` (flags по умолчанию — 'iu'). Если regex
 * не парсится — fallback на literal-match.
 */
export function findPrimaryKeyMatch(prompt, name, useRegex) {
    if (!useRegex) {
        const aliases = parseReferenceAliases(name);
        const hit = aliases.find((alias) => promptContainsReferenceName(prompt, alias));
        return hit ? { kind: 'primary', detail: hit } : null;
    }

    const raw = String(name || '').trim();
    if (!raw) return null;

    let pattern = raw;
    let flags = 'iu';
    const slashMatch = raw.match(/^\/(.+)\/([gimsuvy]*)$/);
    if (slashMatch) {
        pattern = slashMatch[1];
        flags = slashMatch[2] || 'iu';
    }

    try {
        const regex = new RegExp(pattern, flags);
        return regex.test(String(prompt || '')) ? { kind: 'regex', detail: raw } : null;
    } catch (_error) {
        // Broken regex — fallback на literal contains, чтобы юзер хоть как-то
        // видел срабатывание и понял где ошибка.
        if (String(prompt || '').toLowerCase().includes(pattern.toLowerCase())) {
            return { kind: 'regex-fallback', detail: raw };
        }
        return null;
    }
}

/**
 * Обратная совместимость: boolean-версия `findPrimaryKeyMatch`.
 */
export function promptMatchesPrimaryKey(prompt, name, useRegex) {
    return findPrimaryKeyMatch(prompt, name, useRegex) !== null;
}

/**
 * Secondary keys — comma-separated список, каждый ключ должен встретиться в
 * prompt. Secondary keys ВСЕГДА literal (не regex), чтобы юзеру было проще.
 */
export function promptMatchesAllSecondaryKeys(prompt, secondaryKeysRaw) {
    const keys = String(secondaryKeysRaw || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
    if (keys.length === 0) return true;
    return keys.every((key) => promptContainsReferenceName(prompt, key));
}

// ----- Style block / prompt assembly -----

const STYLE_BLOCK_RE = /\[\s*style\s*:\s*[^\]]*\]/gi;

export function injectStyleBlock(prompt, styleValue) {
    const normalizedPrompt = String(prompt || '').trim();
    const normalizedStyle = String(styleValue || '').trim();
    if (!normalizedStyle) {
        return normalizedPrompt;
    }

    const styleBlock = `[STYLE: ${normalizedStyle}]`;
    if (!normalizedPrompt) {
        return styleBlock;
    }

    STYLE_BLOCK_RE.lastIndex = 0;
    if (STYLE_BLOCK_RE.test(normalizedPrompt)) {
        STYLE_BLOCK_RE.lastIndex = 0;
        let replacedFirst = false;
        return normalizedPrompt.replace(STYLE_BLOCK_RE, () => {
            if (replacedFirst) {
                return '';
            }
            replacedFirst = true;
            return styleBlock;
        }).trim();
    }

    return `${styleBlock}\n\n${normalizedPrompt}`.trim();
}

export function injectPlainStyle(prompt, styleValue) {
    const normalizedStyle = String(styleValue || '').trim();
    STYLE_BLOCK_RE.lastIndex = 0;
    const normalizedPrompt = String(prompt || '').replace(STYLE_BLOCK_RE, '').trim();
    if (!normalizedStyle) return normalizedPrompt;
    if (!normalizedPrompt) return normalizedStyle;
    return `${normalizedStyle}\n\n${normalizedPrompt}`;
}

export function resolveEffectiveStyle(tagStyle = '', settings = getSettings()) {
    const activeStyle = getActiveStyle(settings);
    const extensionStyleValue = String(activeStyle?.value || '').trim();
    const originalStyle = String(tagStyle || '').trim();
    return extensionStyleValue || originalStyle;
}

export function buildAdditionalReferencesPromptBlock(matchedRefs = []) {
    const items = matchedRefs
        .map((ref) => {
            const name = String(ref?.name || '').trim();
            const desc = String(ref?.description || '').trim();
            if (name && desc) return `${name}: ${desc}`;
            return desc || name;
        })
        .filter(Boolean);

    if (items.length === 0) {
        return '';
    }

    return `Reference descriptions (use these to keep characters and items visually consistent):\n${items.map((item) => `- ${item}`).join('\n')}`;
}

export function buildFinalGenerationPrompt(
    prompt,
    style,
    matchedAdditionalRefs = [],
    settings = getSettings(),
    { wrapStyle = true, supportsImageReferences = true } = {},
) {
    const effectiveStyle = resolveEffectiveStyle(style, settings);
    let fullPrompt = wrapStyle
        ? injectStyleBlock(prompt, effectiveStyle)
        : injectPlainStyle(prompt, effectiveStyle);

    if (settings.sendRefDescriptions !== false) {
        const additionalReferencesBlock = buildAdditionalReferencesPromptBlock(
            filterPromptReferences(matchedAdditionalRefs, supportsImageReferences),
        );
        if (additionalReferencesBlock) {
            fullPrompt = `${fullPrompt}\n\n${additionalReferencesBlock}`.trim();
        }
    }

    return fullPrompt;
}

// Text-only models receive descriptions without changing the stored image references.
export function filterPromptReferences(refs = [], supportsImageReferences = true) {
    return supportsImageReferences ? refs : refs
        .filter(ref => String(ref?.description || '').trim())
        .map(ref => ({ ...ref, imagePath: '' }));
}

export function getMatchedAdditionalReferences(prompt, settings = getSettings()) {
    const isPowerMode = settings.additionalReferencesMode === 'power';
    const refs = getMatchingLorebooks(settings)
        .flatMap((book) => book.refs.map((ref) => ({ ...ref, _lorebookName: book.name })))
        .map((ref) => ({
            id: String(ref?.id || '').trim(),
            name: String(ref?.name || '').trim(),
            description: String(ref?.description || '').trim(),
            imagePath: normalizeStoredImagePath(ref?.imagePath || ''),
            matchMode: ref?.matchMode === 'always' ? 'always' : 'match',
            enabled: ref?.enabled !== false,
            group: normalizeGroupName(ref?.group),
            priority: isPowerMode && Number.isFinite(ref?.priority) ? ref.priority : 0,
            useRegex: isPowerMode && ref?.useRegex === true,
            secondaryKeys: isPowerMode ? String(ref?.secondaryKeys || '') : '',
            _lorebookName: String(ref?._lorebookName || ''),
        }))
        .filter((ref) => ref.enabled && ref.name && (ref.imagePath || ref.description));

    const matched = [];
    const seenKeys = new Set();

    for (const ref of refs) {
        let matchReason = null;
        if (ref.matchMode === 'always') {
            matchReason = { kind: 'always', detail: '' };
        } else {
            matchReason = findPrimaryKeyMatch(prompt, ref.name, ref.useRegex);
        }
        if (!matchReason) continue;

        // Secondary keys — AND-фильтр (все ключи должны встретиться). Для
        // режима 'always' тоже применяем — позволяет делать условно-always
        // записи вида «отправляй всегда, но только если в промпте есть X».
        if (!promptMatchesAllSecondaryKeys(prompt, ref.secondaryKeys)) {
            continue;
        }

        const dedupeKey = JSON.stringify([ref.name, ref.imagePath, ref.description]);
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        matched.push({ ...ref, _matchReason: matchReason });
    }

    // Сортировка по priority (desc). При равном priority — сохраняем порядок
    // из исходного массива (stable sort в современных движках).
    matched.sort((a, b) => (b.priority || 0) - (a.priority || 0));

    return matched;
}

export function applyConfiguredStyleToTag(tag, settings = getSettings()) {
    if (!tag) {
        return tag;
    }

    const effectiveStyle = resolveEffectiveStyle(tag.style, settings);
    tag.style = effectiveStyle;
    return tag;
}

// ----- Instruction payload parsing -----

const INSTRUCTION_FIELD_NAMES = Object.freeze([
    'style',
    'prompt',
    'aspect_ratio',
    'aspectRatio',
    'preset',
    'image_size',
    'imageSize',
    'quality',
]);

export function normalizeInstructionPayload(text) {
    return String(text || '')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&#34;/g, '"')
        .replace(/&amp;/g, '&');
}

function decodeRelaxedInstructionValue(value) {
    return String(value || '')
        .trim()
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\'/g, "'")
        .replace(/\\\\/g, '\\');
}

function parseRelaxedInstructionObject(payload) {
    const normalized = normalizeInstructionPayload(payload);
    const keyRegex = /(["'])(style|prompt|aspect_ratio|aspectRatio|preset|image_size|imageSize|quality)\1\s*:\s*(["'])/g;
    const matches = Array.from(normalized.matchAll(keyRegex));
    if (matches.length === 0) {
        return null;
    }

    const result = {};

    for (let i = 0; i < matches.length; i++) {
        const match = matches[i];
        const key = match[2];
        const valueQuote = match[3];
        const valueStart = match.index + match[0].length;
        const nextKeyIndex = i + 1 < matches.length ? matches[i + 1].index : normalized.lastIndexOf('}');
        const rawValue = normalized.substring(
            valueStart,
            nextKeyIndex === -1 ? normalized.length : nextKeyIndex
        );

        let value = rawValue.trim();
        if (value.endsWith(',')) {
            value = value.slice(0, -1).trimEnd();
        }
        if (value.endsWith(valueQuote)) {
            value = value.slice(0, -1);
        }

        result[key] = decodeRelaxedInstructionValue(value);
    }

    return Object.keys(result).length > 0 ? result : null;
}

export function parseInstructionObject(payload) {
    const normalized = normalizeInstructionPayload(payload);

    try {
        return JSON.parse(normalized);
    } catch (error) {
        const relaxed = parseRelaxedInstructionObject(normalized);
        if (relaxed) {
            return relaxed;
        }
        throw error;
    }
}

// ----- Instruction → HTML serializer (для upgrade и persist) -----

export function buildInstructionData(tag) {
    const data = {};

    if (tag.style) data.style = tag.style;
    if (tag.prompt) data.prompt = tag.prompt;
    if (tag.aspectRatio) data.aspect_ratio = tag.aspectRatio;
    if (tag.preset) data.preset = tag.preset;
    if (tag.imageSize) data.image_size = tag.imageSize;
    if (tag.quality) data.quality = tag.quality;

    return data;
}

export function getInstructionAttributeValue(tag) {
    if (tag.isNewFormat && tag.fullMatch) {
        const instructionMatch = tag.fullMatch.match(/data-iig-instruction\s*=\s*(['"])([\s\S]*?)\1/i);
        if (instructionMatch) {
            return instructionMatch[2];
        }
    }

    return JSON.stringify(buildInstructionData(tag));
}

export function isGeneratedVideoResult(value) {
    return Boolean(value) && typeof value === 'object' && value.kind === 'video' && typeof value.dataUrl === 'string';
}

export function createGeneratedMediaElement(result, tag) {
    if (isGeneratedVideoResult(result)) {
        const video = document.createElement('video');
        video.className = 'iig-generated-video';
        video.src = result.dataUrl;
        video.controls = true;
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.playsInline = true;
        video.title = `Style: ${tag.style}\nPrompt: ${tag.prompt}`;
        if (result.posterDataUrl) {
            video.poster = result.posterDataUrl;
        }
        return video;
    }

    const img = document.createElement('img');
    img.className = 'iig-generated-image';
    img.src = result;
    img.alt = tag.prompt;
    img.title = `Style: ${tag.style}\nPrompt: ${tag.prompt}`;
    return img;
}

export function buildPersistedVideoTag(templateHtml, persistedSrc, posterSrc = '') {
    const safeSrc = sanitizeForHtml(persistedSrc);
    let html = String(templateHtml || '').trim()
        .replace(/^<(?:img|video)\b/i, '<video controls autoplay loop muted playsinline')
        .replace(/<\/video>\s*$/i, '')
        .replace(/\/?>\s*$/i, '')
        .replace(/src\s*=\s*(['"])[^'"]*\1/i, () => `src="${safeSrc}"`);
    if (!/\s+src\s*=/i.test(html)) {
        html = html.replace(/^<video\b/i, `<video src="${safeSrc}"`);
    }
    html = html.replace(/\s+poster\s*=\s*(['"])[\s\S]*?\1/i, '');
    if (posterSrc) {
        const safePosterSrc = sanitizeForHtml(posterSrc);
        html = html.replace(/^<video\b/i, `<video poster="${safePosterSrc}"`);
    }
    return `${html}></video>`;
}

export function buildPendingLegacyTag(tag) {
    const instruction = sanitizeForSingleQuotedAttribute(getInstructionAttributeValue(tag));
    return `<img data-iig-instruction='${instruction}' src="[IMG:GEN]">`;
}

export function buildPersistedImageTag(tag, persistedSrc) {
    const templateHtml = tag?.isNewFormat ? tag.fullMatch : buildPendingLegacyTag(tag);
    const safeSrc = sanitizeForHtml(persistedSrc);
    let html = String(templateHtml || '');
    if (/\s+src\s*=/i.test(html)) {
        return html.replace(/src\s*=\s*(['"])[^'"]*\1/i, () => `src="${safeSrc}"`);
    }
    return html.replace(/(<(?:img|video)\b[^>]*?)(\/?>)/i, (_match, openTag, close) => `${openTag} src="${safeSrc}"${close}`);
}

export function buildPersistedMediaTag(tag, generated, persistedSrc, posterSrc = '') {
    return isGeneratedVideoResult(generated)
        ? buildPersistedVideoTag(tag?.fullMatch, persistedSrc, posterSrc)
        : buildPersistedImageTag(tag, persistedSrc);
}

export function convertLegacyTagsToInstructionFormat(message, tags) {
    let convertedLegacyTags = 0;

    for (const tag of tags) {
        if (tag.isNewFormat) {
            continue;
        }

        const pendingTag = buildPendingLegacyTag(tag);
        replaceTagInMessageSource(message, tag, pendingTag);
        tag.fullMatch = pendingTag;
        tag.isNewFormat = true;
        convertedLegacyTags += 1;
    }

    return convertedLegacyTags;
}

export function bindRenderedMediaTags(mesTextEl, tags) {
    const media = [...mesTextEl.querySelectorAll('img, video')];
    const marked = media.filter(node => node.hasAttribute('data-iig-instruction'));
    const used = new Set();
    const sourceUrl = value => {
        try { return new URL(value, document.baseURI).href; }
        catch { return String(value || ''); }
    };
    const sourceUrls = tags.map(tag => {
        if (!tag.isNewFormat) return '';
        const template = document.createElement('template');
        template.innerHTML = tag.fullMatch;
        const src = tag.existingSrc || template.content.querySelector('img, video')?.getAttribute('src');
        return src ? sourceUrl(src) : '';
    });
    return tags.map((tag, index) => {
        const matchesKind = node => !used.has(node) && node.tagName.toLowerCase() === (tag.mediaTagName || 'img');
        let node = marked.find(candidate => {
            if (!matchesKind(candidate)) return false;
            try {
                const data = parseInstructionObject(candidate.getAttribute('data-iig-instruction'));
                return String(data.prompt || '') === tag.prompt && String(data.style || '') === tag.style;
            } catch { return false; }
        });
        if (!node && tag.isNewFormat) {
            // Only restore metadata on media belonging to this source tag, never a decorative image.
            const url = sourceUrls[index];
            const sameSource = media.filter(candidate => candidate.tagName.toLowerCase() === (tag.mediaTagName || 'img')
                && sourceUrl(candidate.getAttribute('src') || '') === url);
            const expected = sourceUrls.filter((value, i) => value === url
                && (tags[i].mediaTagName || 'img') === (tag.mediaTagName || 'img')).length;
            if (url && sameSource.length === expected) node = sameSource.find(matchesKind);
        }
        if (!node && marked.length === tags.length) node = marked.find(matchesKind);
        if (!node) return null;
        used.add(node);
        const instruction = JSON.stringify(buildInstructionData(tag));
        if (node.getAttribute('data-iig-instruction') !== instruction) node.setAttribute('data-iig-instruction', instruction);
        if (node.getAttribute('data-iig-tag-index') !== String(index)) node.setAttribute('data-iig-tag-index', String(index));
        return node;
    });
}

const messageBindingCache = new WeakMap();

export async function restoreMessageImageBindings(message, mesTextEl) {
    // Loading slots still belong to the previous source; do not reassign their siblings.
    if (mesTextEl.querySelector('.iig-loading-placeholder')) return [];
    const source = message?.mes;
    const blocks = message?.extra?.extblocks;
    const display = message?.extra?.display_text;
    if (!String(source || '').includes('data-iig-instruction') && !String(blocks || '').includes('data-iig-instruction')) return [];
    const externalBlocks = getSettings().externalBlocks;
    let cached = messageBindingCache.get(message);
    if (!cached || cached.source !== source || cached.blocks !== blocks || cached.externalBlocks !== externalBlocks) {
        cached = { source, blocks, externalBlocks, tags: parseMessageImageTags(message, { forceAll: true, quiet: true }) };
        messageBindingCache.set(message, cached);
    }
    const tags = await cached.tags;
    if (!mesTextEl.isConnected || mesTextEl.querySelector('.iig-loading-placeholder')
        || message?.mes !== source || message?.extra?.extblocks !== blocks
        || message?.extra?.display_text !== display || getSettings().externalBlocks !== externalBlocks) return [];
    return bindRenderedMediaTags(mesTextEl, tags);
}

export function rerenderMessageHtml(context, message, settings, messageId, mesTextEl) {
    if (!mesTextEl) {
        return;
    }

    const formattedMessage = typeof context.messageFormatting === 'function'
        ? context.messageFormatting(
            getMessageRenderText(message, settings),
            message.name,
            message.is_system,
            message.is_user,
            messageId
        )
        : getMessageRenderText(message, settings);

    mesTextEl.innerHTML = formattedMessage;
    restoreMessageImageBindings(message, mesTextEl).catch(error => iigLog('WARN', 'Could not restore image controls:', error));
}

// ----- Core tag parser -----

/**
 * Parse image generation tags from message text.
 * Supports two formats:
 *   NEW:    <img|video data-iig-instruction='{"style":"...","prompt":"..."}' src="...">
 *   LEGACY: [IMG:GEN:{"style":"...","prompt":"..."}]
 *
 * @param {string} text - Message text
 * @param {object} options
 * @param {boolean} [options.checkExistence=false] - Проверять существование файлов по указанному `src` (детект галлюцинаций LLM).
 * @param {boolean} [options.forceAll=false] - Включать все теги с инструкциями даже если src выглядит валидным (режим regenerate).
 */
export async function parseImageTags(text, options = {}) {
    const { checkExistence = false, forceAll = false } = options;
    const log = options.quiet ? () => {} : iigLog;
    const tags = [];

    // === NEW FORMAT: <img|video data-iig-instruction="{...}" src="..."> ===
    // LLM часто генерирует ломаный HTML с неэкранированными кавычками — парсим вручную.
    const imgTagMarker = 'data-iig-instruction=';
    let searchPos = 0;

    while (true) {
        const markerPos = text.indexOf(imgTagMarker, searchPos);
        if (markerPos === -1) break;

        // Find the start of the media tag.
        const imgStart = text.lastIndexOf('<img', markerPos);
        const videoStart = text.lastIndexOf('<video', markerPos);
        const mediaStart = Math.max(imgStart, videoStart);
        const isVideoTag = mediaStart === videoStart && videoStart !== -1;
        const tagName = isVideoTag ? 'video' : 'img';
        if (mediaStart === -1 || markerPos - mediaStart > 800) {
            searchPos = markerPos + 1;
            continue;
        }

        // Find the JSON start (first { after the marker)
        const afterMarker = markerPos + imgTagMarker.length;
        let jsonStart = text.indexOf('{', afterMarker);
        if (jsonStart === -1 || jsonStart > afterMarker + 10) {
            searchPos = markerPos + 1;
            continue;
        }

        // Find matching closing brace using brace counting
        let braceCount = 0;
        let jsonEnd = -1;
        let inString = false;
        let escapeNext = false;

        for (let i = jsonStart; i < text.length; i++) {
            const char = text[i];

            if (escapeNext) {
                escapeNext = false;
                continue;
            }

            if (char === '\\' && inString) {
                escapeNext = true;
                continue;
            }

            if (char === '"') {
                inString = !inString;
                continue;
            }

            if (!inString) {
                if (char === '{') {
                    braceCount++;
                } else if (char === '}') {
                    braceCount--;
                    if (braceCount === 0) {
                        jsonEnd = i + 1;
                        break;
                    }
                }
            }
        }

        if (jsonEnd === -1) {
            searchPos = markerPos + 1;
            continue;
        }

        // Find the end of the media tag.
        let mediaEnd = -1;
        if (isVideoTag) {
            mediaEnd = text.indexOf('</video>', jsonEnd);
            if (mediaEnd !== -1) {
                mediaEnd += '</video>'.length;
            }
        } else {
            mediaEnd = text.indexOf('>', jsonEnd);
            if (mediaEnd !== -1) {
                mediaEnd += 1;
            }
        }
        if (mediaEnd === -1) {
            searchPos = markerPos + 1;
            continue;
        }

        const fullImgTag = text.substring(mediaStart, mediaEnd);
        const instructionJson = text.substring(jsonStart, jsonEnd);

        // Check if src needs generation
        // Quoted paths may contain spaces; instruction text is not a source attribute.
        const mediaAttributes = text.substring(mediaStart, jsonStart) + text.substring(jsonEnd, mediaEnd);
        const srcMatch = mediaAttributes.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+))/i);
        const srcValue = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';

        // Determine if this needs generation
        let needsGeneration = false;
        const hasMarker = srcValue.includes('[IMG:GEN]') || srcValue.includes('[IMG:');
        const hasErrorImage = srcValue.includes('error.svg'); // Our error placeholder - NO auto-retry
        const hasStoppedImage = srcValue.includes('stopped.svg'); // Our stop placeholder - NO auto-retry
        const hasPath = srcValue && srcValue.startsWith('/') && srcValue.length > 5;

        // Skip error/stopped images - user must click to retry manually (prevents conflict on swipe)
        if ((hasErrorImage || hasStoppedImage) && !forceAll) {
            log('INFO', `Skipping ${hasStoppedImage ? 'stopped' : 'error'} image (click to retry): ${srcValue.substring(0, 50)}`);
            searchPos = mediaEnd;
            continue;
        }

        if (forceAll) {
            // Regeneration mode: include all tags with instruction (user-triggered)
            needsGeneration = true;
            log('INFO', `Force regeneration mode: including ${srcValue.substring(0, 30)}`);
        } else if (hasMarker || !srcValue) {
            // Explicit marker or empty src = needs generation
            needsGeneration = true;
        } else if (hasPath && checkExistence) {
            // Has a path - check if file actually exists
            const exists = await checkFileExists(srcValue);
            if (!exists) {
                // File doesn't exist = LLM hallucinated the path
                log('WARN', `File does not exist (LLM hallucination?): ${srcValue}`);
                needsGeneration = true;
            } else {
                log('INFO', `Skipping existing image: ${srcValue.substring(0, 50)}`);
            }
        } else if (hasPath) {
            // Has path but not checking existence - skip
            log('INFO', `Skipping path (no existence check): ${srcValue.substring(0, 50)}`);
            searchPos = mediaEnd;
            continue;
        }

        if (!needsGeneration) {
            searchPos = mediaEnd;
            continue;
        }

        try {
            const data = parseInstructionObject(instructionJson);

            tags.push({
                fullMatch: fullImgTag,
                index: mediaStart,
                style: data.style || '',
                prompt: data.prompt || '',
                aspectRatio: data.aspect_ratio || data.aspectRatio || null,
                preset: data.preset || null,
                imageSize: data.image_size || data.imageSize || null,
                quality: data.quality || null,
                isNewFormat: true,
                mediaTagName: tagName,
                existingSrc: hasPath ? srcValue : null, // Store existing src for logging
            });

            log('INFO', `Found NEW format tag: ${data.prompt?.substring(0, 50)}`);
        } catch (e) {
            log('WARN', `Failed to parse instruction JSON: ${instructionJson.substring(0, 100)}`, e.message);
        }

        searchPos = mediaEnd;
    }

    // === LEGACY FORMAT: [IMG:GEN:{...}] ===
    const marker = '[IMG:GEN:';
    let searchStart = 0;

    while (true) {
        const markerIndex = text.indexOf(marker, searchStart);
        if (markerIndex === -1) break;

        const jsonStart = markerIndex + marker.length;

        // Find the matching closing brace for JSON
        let braceCount = 0;
        let jsonEnd = -1;
        let inString = false;
        let escapeNext = false;

        for (let i = jsonStart; i < text.length; i++) {
            const char = text[i];

            if (escapeNext) {
                escapeNext = false;
                continue;
            }

            if (char === '\\' && inString) {
                escapeNext = true;
                continue;
            }

            if (char === '"') {
                inString = !inString;
                continue;
            }

            if (!inString) {
                if (char === '{') {
                    braceCount++;
                } else if (char === '}') {
                    braceCount--;
                    if (braceCount === 0) {
                        jsonEnd = i + 1;
                        break;
                    }
                }
            }
        }

        if (jsonEnd === -1) {
            searchStart = jsonStart;
            continue;
        }

        const jsonStr = text.substring(jsonStart, jsonEnd);

        const afterJson = text.substring(jsonEnd);
        if (!afterJson.startsWith(']')) {
            searchStart = jsonEnd;
            continue;
        }

        const tagOnly = text.substring(markerIndex, jsonEnd + 1);

        try {
            const data = parseInstructionObject(jsonStr);

            tags.push({
                fullMatch: tagOnly,
                index: markerIndex,
                style: data.style || '',
                prompt: data.prompt || '',
                aspectRatio: data.aspect_ratio || data.aspectRatio || null,
                preset: data.preset || null,
                imageSize: data.image_size || data.imageSize || null,
                quality: data.quality || null,
                isNewFormat: false,
            });

            log('INFO', `Found LEGACY format tag: ${data.prompt?.substring(0, 50)}`);
        } catch (e) {
            log('WARN', `Failed to parse legacy tag JSON: ${jsonStr.substring(0, 100)}`, e.message);
        }

        searchStart = jsonEnd + 1;
    }

    return tags;
}
