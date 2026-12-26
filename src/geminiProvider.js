/** Gemini image generation and model discovery. */
import { getSettings, iigLog, getEffectiveEndpoint, getEffectiveRefInstruction } from './settings.js';
import { fetchWithTimeout, parseImageDataUrl, ProviderError, isRetryableHttpStatus } from './utils.js';
import { buildFinalGenerationPrompt, formatAdditionalReference } from './parser.js';
import { Provider, buildGenerationUrl, resolveImageRequest, throwAsProviderError } from './providerBase.js';
import { isImageModel, getGeminiCapabilities } from './modelCapabilities.js';
import { getReferenceImage, getReferenceDescription } from './references.js';
import { geminiImageLabel, collectProviderReferences } from './providerReferences.js';

// ----- Gemini (nano-banana, gemini-*-image) -----

const GEMINI_REQUEST_TIMEOUT_MS = 600_000;

/**
 * Парсит ошибку от Gemini-ответа в единообразный вид.
 * Формат Google: `{ error: { code, message, status } }`.
 */
async function parseGeminiError(response) {
    const raw = await response.text().catch(() => '');
    let payload = null;
    try {
        payload = raw ? JSON.parse(raw) : null;
    } catch (_e) {
        payload = null;
    }
    const err = payload?.error || {};
    const message = err.message || raw || `HTTP ${response.status}`;
    const code = err.status || err.code || String(response.status);
    return { message: String(message).slice(0, 800), code, status: response.status };
}

function geminiInlineData(ref) {
    const image = getReferenceImage(ref);
    if (image.startsWith('data:')) {
        const { mimeType, base64Data } = parseImageDataUrl(image);
        return { mimeType, data: base64Data };
    }
    // Direct callers can supply bare base64 without a declared MIME type.
    const mimeType = image.startsWith('/9j/') ? 'image/jpeg'
        : image.startsWith('UklGR') ? 'image/webp'
        : image.startsWith('R0lGOD') ? 'image/gif' : 'image/png';
    return { mimeType, data: image };
}

export class GeminiProvider extends Provider {
    get id() { return 'gemini'; }
    get displayName() { return 'Gemini / nano-banana'; }

    get capabilities() {
        return { ...super.capabilities, referencesFormat: 'dataUrl' };
    }

    async collectReferences(ctx) {
        const model = ctx.providerOptions?.model || (ctx.settings || getSettings()).model;
        const maxRefs = getGeminiCapabilities(model).maxReferences;
        return collectProviderReferences(ctx, maxRefs, 'dataUrl', [['user', 'sendUserAvatar'], ['char', 'sendCharAvatar']]);
    }

    buildPrompt(prompt, style, matchedRefs = [], settings, references) {
        if (!settings.geminiImagesFirst || !references.length) {
            return buildFinalGenerationPrompt(prompt, style, matchedRefs, settings);
        }

        const captioned = new Set();
        const labels = references.map((ref, index) => {
            const match = matchedRefs[ref.matchedIndex];
            if (match) {
                if (settings.sendRefDescriptions === false) return '';
                captioned.add(ref.matchedIndex);
                return geminiImageLabel(index + 1, formatAdditionalReference(match));
            }
            return geminiImageLabel(index + 1, getReferenceDescription(ref));
        }).filter(Boolean);
        const remaining = matchedRefs.filter((_, index) => !captioned.has(index));
        const scene = buildFinalGenerationPrompt(prompt, style, remaining, settings);
        return labels.length ? `${labels.join('\n')}\n\n${scene}` : scene;
    }

    async generate({ prompt, style, references = [], options = {}, settings = getSettings() }) {
        const { model, caps, aspectRatio, imageSize, native } = resolveImageRequest(settings, options);
        const modelPath = model.split('/').map(encodeURIComponent).join('/');
        const url = buildGenerationUrl(settings, `/v1beta/models/${modelPath}:generateContent`);

        iigLog(
            'INFO',
            `Gemini ${model} (caps maxRefs=${caps.maxReferences}): aspect=${aspectRatio} size=${imageSize || '(default)'}`
        );

        const images = references.slice(0, caps.maxReferences);
        const parts = [];
        for (const [idx, ref] of images.entries()) {
            if (!settings.geminiImagesFirst) {
                const label = geminiImageLabel(idx + 1, getReferenceDescription(ref));
                if (label) parts.push({ text: label });
            }
            parts.push({ inlineData: geminiInlineData(ref) });
        }

        let fullPrompt = this.buildPrompt(prompt, style, options.matchedAdditionalRefs, settings, images);

        if (images.length > 0) {
            const refInstruction = getEffectiveRefInstruction(settings);
            if (refInstruction) {
                fullPrompt = `${refInstruction}\n\n${fullPrompt}`;
            }
        }

        parts.push({ text: fullPrompt });

        console.log(`[IIG] Gemini request: ${images.length} reference image(s) + prompt (${fullPrompt.length} chars)`);

        const imageConfig = { aspectRatio };
        if (imageSize) {
            imageConfig.imageSize = imageSize;
        }

        const body = {
            contents: [{
                role: 'user',
                parts: parts,
            }],
            generationConfig: {
                responseModalities: ['TEXT', 'IMAGE'],
                imageConfig,
            },
        };

        iigLog('INFO', `Gemini request config: model=${model}, aspectRatio=${aspectRatio}, imageSize=${imageSize || '(default)'}, promptLength=${fullPrompt.length}, refImages=${references.length}`);

        const authHeader = native
            ? { 'x-goog-api-key': settings.apiKey }
            : { 'Authorization': `Bearer ${settings.apiKey}` };
        const signal = options.signal || null;

        let result;
        try {
            result = await fetchWithTimeout(url, {
                method: 'POST',
                headers: {
                    ...authHeader,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
            }, GEMINI_REQUEST_TIMEOUT_MS, signal, async response => {
                if (!response.ok) {
                    const { message, code, status } = await parseGeminiError(response);
                    throw new ProviderError({
                        message: `Gemini ${model} ${status} ${code}: ${message}`,
                        code,
                        status,
                        retryable: isRetryableHttpStatus(status),
                        providerId: 'gemini',
                    });
                }
                return response.json();
            });
        } catch (error) {
            throwAsProviderError(error, `Gemini ${model}`, 'gemini', signal);
        }

        const candidates = result.candidates || [];
        if (candidates.length === 0) {
            iigLog('ERROR', 'Gemini empty-candidates response body:', result);
            throw new ProviderError({
                message: `No candidates in Gemini response. Body keys: ${Object.keys(result || {}).join(',')}`,
                code: 'empty_response',
                retryable: false,
                providerId: 'gemini',
            });
        }

        const responseParts = candidates[0].content?.parts || [];

        for (const part of responseParts) {
            if (part.thought === true) continue;
            // Check both camelCase and snake_case variants
            if (part.inlineData) {
                return `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`;
            }
            if (part.inline_data) {
                return `data:${part.inline_data.mime_type};base64,${part.inline_data.data}`;
            }
        }

        iigLog('ERROR', 'Gemini no-image response body:', result);
        throw new ProviderError({
            message: `No image found in Gemini response. Parts: ${responseParts.length}, types: [${responseParts.map(p => Object.keys(p).join('+')).join(' | ')}]`,
            code: 'no_image',
            retryable: false,
            providerId: 'gemini',
        });
    }

    /**
     * Gemini models listing. Стратегия двух попыток:
     *   1) Нативный Google API: `GET {endpoint}/v1beta/models?key={apiKey}`
     *      — ответ формата `{ models: [{ name: 'models/gemini-...', ...supportedGenerationMethods }] }`.
     *   2) OpenAI-совместимый прокси: `GET {endpoint}/v1/models` с `Authorization: Bearer`
     *      — ответ формата `{ data: [{ id }] }`.
     *
     * Если первая попытка провалилась (4xx/5xx/network) — пробуем вторую.
     * Фильтруем только image-генеративные модели (см. isImageModel).
     */
    async fetchModels() {
        const settings = getSettings();
        const endpoint = getEffectiveEndpoint(settings);

        if (!endpoint || !settings.apiKey) {
            console.warn('[IIG] Gemini fetchModels: endpoint or API key not set');
            return [];
        }

        // Attempt 1 — native Google API.
        try {
            const url = `${endpoint}/v1beta/models?key=${encodeURIComponent(settings.apiKey)}`;
            const response = await fetch(url, { method: 'GET' });
            if (response.ok) {
                const data = await response.json();
                const models = Array.isArray(data?.models) ? data.models : [];
                // name = 'models/gemini-2.5-flash-image' → вырезаем 'models/'.
                return models
                    .map(m => String(m?.name || '').replace(/^models\//, ''))
                    .filter(id => id && isImageModel(id));
            }
            console.debug('[IIG] Gemini native /v1beta/models failed, status', response.status);
        } catch (e) {
            console.debug('[IIG] Gemini native /v1beta/models error', e?.message || e);
        }

        // Attempt 2 — OpenAI-compatible proxy fallback.
        try {
            const url = `${endpoint}/v1/models`;
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${settings.apiKey}` },
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const data = await response.json();
            const models = Array.isArray(data?.data) ? data.data : [];
            return models.map(m => m.id).filter(id => id && isImageModel(id));
        } catch (e) {
            throw new Error(`Gemini fetchModels: both /v1beta/models and /v1/models failed (${e?.message || e})`);
        }
    }
}
