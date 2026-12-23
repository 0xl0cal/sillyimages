/** Model classification, limits and parameter normalization; no network or DOM. */
export const MAX_GENERATION_REFERENCE_IMAGES = 5;

const IMAGE_MODEL_KEYWORDS = [
    'dall-e', 'midjourney', 'mj', 'journey', 'stable-diffusion', 'sdxl', 'flux',
    'imagen', 'drawing', 'paint', 'image', 'seedream', 'hidream', 'dreamshaper',
    'ideogram', 'nano-banana', 'nanobanana', 'gpt-image', 'wanx', 'qwen',
];

const VIDEO_MODEL_KEYWORDS = [
    'sora', 'kling', 'jimeng', 'veo', 'pika', 'runway', 'luma',
    'video', 'gen-3', 'minimax', 'cogvideo', 'mochi', 'seedance',
    'vidu', 'wan-ai', 'hunyuan', 'hailuo',
];

const NB3 = 'gemini-nano-banana-3';
const NB21 = 'gemini-nano-banana-2.1';
const NB2_LITE = 'gemini-3.1-flash-lite-image';
const NB3_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana[-_ ]?3(?:$|[^a-z0-9.])/i;
const NB21_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana[-_ ]?2[.-]1(?:$|[^a-z0-9])/i;
const NB2_LITE_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana[-_ ]?2[-_ ]?lite(?:$|[^a-z0-9])/i;
const NB2_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana[-_ ]?2(?:$|[^a-z0-9.])/i;
const NB_PRO_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana[-_ ]?pro(?:$|[^a-z0-9])/i;
const NB_ANY_LABEL = /(?:^|[^a-z0-9])nano[-_ ]?banana/i;

// Only native servers use canonical IDs. Proxy labels are opaque, including prefixes and suffixes.
export function nativeImageModel(apiType, model) {
    if (!/^(?:(?:google|models)\/)?(?:gemini-)?nano[-_ ]?banana[-_ ]?3$/i.test(String(model || '').trim())) return model;
    return apiType === 'openrouter' ? 'google/' + NB3 : NB3;
}

// ----- Model detection helpers -----

export function isImageModel(modelId) {
    const mid = String(modelId || '').toLowerCase();

    // Exclude video models
    for (const kw of VIDEO_MODEL_KEYWORDS) {
        if (mid.includes(kw)) return false;
    }

    // Exclude vision models
    if (mid.includes('vision') && mid.includes('preview')) return false;

    return NB_ANY_LABEL.test(mid) || IMAGE_MODEL_KEYWORDS.some(kw => mid.includes(kw));
}

export function isGeminiModel(modelId) {
    return classifyGeminiModel(modelId) !== 'unknown';
}

/**
 * Классификация модели Gemini Image.
 *
 * Возвращает одну из:
 *   - `'gemini-nano-banana-3'`        (Nano Banana 3)
 *   - `'gemini-nano-banana-2.1'`      (Nano Banana 2.1)
 *   - `'gemini-3.1-flash-lite-image'` (Nano Banana 2 Lite)
 *   - `'gemini-3.1-flash-image'`      (Nano Banana 2)
 *   - `'gemini-3-pro-image'`          (Nano Banana Pro)
 *   - `'gemini-2.5-flash-image'`      (Nano Banana — legacy 2.5 Flash Image)
 *   - `'unknown'` — вернётся optimistic default для прокси с кастомными id.
 */
export function classifyGeminiModel(modelId) {
    const id = String(modelId || '').toLowerCase().trim();
    if (!id) return 'unknown';

    const clean = id.replace(/^models\//, '');
    const slashIdx = clean.lastIndexOf('/');
    const bareId = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;

    if (bareId.startsWith(NB3) || NB3_LABEL.test(id)) return NB3;
    if (bareId.startsWith(NB21) || bareId.startsWith('gemini-nano-banana-2-1') || NB21_LABEL.test(id)) return NB21;
    if (bareId.startsWith(NB2_LITE) || NB2_LITE_LABEL.test(id)) return NB2_LITE;

    // Официальные id — проверяем точные префиксы.
    if (bareId.startsWith('gemini-3.1-flash-image')) return 'gemini-3.1-flash-image';
    if (bareId.startsWith('gemini-3-pro-image')) return 'gemini-3-pro-image';
    if (bareId.startsWith('gemini-2.5-flash-image')) return 'gemini-2.5-flash-image';

    // Прокси-алиасы. Проверяем по убыванию специфичности.
    if (NB2_LABEL.test(id)) return 'gemini-3.1-flash-image';
    if (NB_PRO_LABEL.test(id)) return 'gemini-3-pro-image';
    if (NB_ANY_LABEL.test(id)) return 'gemini-2.5-flash-image';

    return 'unknown';
}

/**
 * Capabilities каждой Gemini-модели по официальным докам Google.
 *
 * - `maxReferences` — общее число входных картинок, которое модель обрабатывает
 *   с высокой точностью (3 / 11 / 14).
 * - `imageSizes` — whitelist значений для поля `imageConfig.imageSize`; для
 *   2.5 Flash Google игнорирует/не поддерживает параметр → `null`.
 * - `aspectRatios` — whitelist значений `imageConfig.aspectRatio`.
 */
const STANDARD_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const EXTENDED_ASPECTS = [...STANDARD_ASPECTS, '1:4', '4:1', '1:8', '8:1'];
const STANDARD_SIZES = ['1K', '2K', '4K'];
const GEMINI_CAPS = Object.freeze({
    [NB3]: {
        maxReferences: 14,
        imageSizes: [...STANDARD_SIZES, '8K'],
        aspectRatios: EXTENDED_ASPECTS,
    },
    [NB21]: {
        maxReferences: 14,
        imageSizes: STANDARD_SIZES,
        aspectRatios: EXTENDED_ASPECTS,
    },
    [NB2_LITE]: {
        maxReferences: 14,
        imageSizes: ['1K'],
        aspectRatios: EXTENDED_ASPECTS,
    },
    'gemini-3.1-flash-image': {
        maxReferences: 14,
        imageSizes: ['512', ...STANDARD_SIZES],
        aspectRatios: EXTENDED_ASPECTS,
    },
    'gemini-3-pro-image': {
        maxReferences: 11,
        imageSizes: STANDARD_SIZES,
        aspectRatios: STANDARD_ASPECTS,
    },
    'gemini-2.5-flash-image': {
        maxReferences: 3,
        imageSizes: null, // модель не принимает imageSize, не отправляем
        aspectRatios: STANDARD_ASPECTS,
    },
    'unknown': {
        maxReferences: MAX_GENERATION_REFERENCE_IMAGES,
        imageSizes: STANDARD_SIZES,
        aspectRatios: STANDARD_ASPECTS,
    },
});

export function getGeminiCapabilities(modelId) {
    return GEMINI_CAPS[classifyGeminiModel(modelId)] || GEMINI_CAPS.unknown;
}

// ----- OpenRouter capabilities -----

/**
 * Классификация OpenRouter image-модели по префиксу провайдера или известному Gemini/Nano Banana id.
 *
 * Возвращает одну из:
 *   - `'gemini-nano-banana-3'`
 *   - `'gemini-nano-banana-2.1'`
 *   - `'gemini-3.1-flash-lite-image'`
 *   - `'gemini-3.1-flash-image'`
 *   - `'gemini-3-pro-image'`
 *   - `'gemini-2.5-flash-image'`
 *   - `'flux'`     — black-forest-labs/flux.*
 *   - `'sourceful'`
 *   - `'unknown'`
 */
export function classifyOpenRouterModel(modelId) {
    const id = String(modelId || '').toLowerCase().trim();
    if (!id) return 'unknown';

    const geminiKind = classifyGeminiModel(id);
    if (geminiKind !== 'unknown') return geminiKind;

    if (id.startsWith('black-forest-labs/')) return 'flux';
    if (id.startsWith('sourceful/')) return 'sourceful';
    return 'unknown';
}

export function isGeminiOpenRouterModel(modelId) {
    return classifyOpenRouterModel(modelId).startsWith('gemini-');
}

const ROUTER_NB3 = { ...GEMINI_CAPS[NB3], imageSizes: STANDARD_SIZES };
const ROUTER_DEFAULT = { ...GEMINI_CAPS.unknown, imageSizes: null };

/**
 * Capabilities OpenRouter-модели. Для gemini-* делегируется в GEMINI_CAPS,
 * иначе — generic (без image_size, общий aspect whitelist).
 */
export function getOpenRouterCapabilities(modelId) {
    const kind = classifyOpenRouterModel(modelId);
    if (kind === NB3) return ROUTER_NB3;
    return kind.startsWith('gemini-') ? GEMINI_CAPS[kind] : ROUTER_DEFAULT;
}

export function resolveImageOptions(settings, options = {}) {
    const model = options.model || settings.model;
    const caps = settings.apiType === 'gemini' ? getGeminiCapabilities(model)
        : settings.apiType === 'openrouter' ? getOpenRouterCapabilities(model) : null;
    if (!caps) return null;
    const pick = (values, key, fallback) => values.includes(options[key]) ? options[key]
        : values.includes(settings[key]) ? settings[key] : fallback;
    return {
        model, caps,
        aspectRatio: pick(caps.aspectRatios, 'aspectRatio', '1:1'),
        imageSize: caps.imageSizes ? pick(caps.imageSizes, 'imageSize', '1K') : null,
    };
}

/**
 * Классификация модели OpenAI-совместимого API.
 * Возвращает строку-идентификатор семейства.
 */
export function classifyOpenAIModel(modelId) {
    const id = String(modelId || '').toLowerCase().trim();
    // Сначала специфичные подстроки, потом общие.
    if (id.includes('gpt-image-1.5') || id.includes('gpt-image-1-5')) return 'gpt-image-1.5';
    if (id.includes('gpt-image-1-mini')) return 'gpt-image-1-mini';
    if (id.includes('gpt-image-1')) return 'gpt-image-1';
    if (id.includes('gpt-image')) return 'gpt-image'; // generic prefix
    if (id.includes('flux-1-kontext')) return 'flux-kontext';
    if (id.includes('dall-e-3')) return 'dall-e-3';
    if (id.includes('dall-e-2')) return 'dall-e-2';
    return 'unknown';
}

/**
 * Считается ли модель «GPT Image семейством» — для них /edits поддерживает
 * множественные референсы через `image[]`.
 */
export function isGptImageFamily(kind) {
    return kind === 'gpt-image-1.5' || kind === 'gpt-image-1-mini'
        || kind === 'gpt-image-1' || kind === 'gpt-image';
}

/**
 * Максимум референсов, поддерживаемых конкретной моделью в `/v1/images/edits`:
 *   - gpt-image-*: до `MAX_GENERATION_REFERENCE_IMAGES` (мультиреф `image[]`).
 *   - flux-1-kontext-*: 1 (у Flux Kontext дизайн — один reference).
 *   - dall-e-2: 1.
 *   - dall-e-3 / unknown: 0 — через /edits они не ходят.
 */
export function getOpenAIModelMaxReferences(kind) {
    if (isGptImageFamily(kind)) return MAX_GENERATION_REFERENCE_IMAGES;
    if (kind === 'flux-kontext') return 1;
    if (kind === 'dall-e-2') return 1;
    return 0;
}

/**
 * aspect ratio → size для конкретного семейства модели.
 * Таблица из PLAN.md (раздел про OpenAI). Где размер не определён,
 * возвращает null — вызывающий код берёт settings.size либо 'auto'.
 */
export function aspectRatioToSize(aspect, modelKind) {
    if (!aspect) return null;

    // gpt-image-1.5 и gpt-image-1-mini и gpt-image-1: фиксированный список.
    if (modelKind === 'gpt-image-1.5' || modelKind === 'gpt-image-1-mini' || modelKind === 'gpt-image-1' || modelKind === 'gpt-image') {
        const map = {
            '1:1': '1024x1024',
            '16:9': '1536x1024',
            '9:16': '1024x1536',
            '3:2': '1536x1024',
            '2:3': '1024x1536',
            '4:3': '1536x1024',
            '3:4': '1024x1536',
        };
        return map[aspect] || null;
    }

    // dall-e-3
    if (modelKind === 'dall-e-3') {
        const map = {
            '1:1': '1024x1024',
            '16:9': '1792x1024',
            '9:16': '1024x1792',
        };
        return map[aspect] || null;
    }

    // dall-e-2 — только квадраты
    if (modelKind === 'dall-e-2') {
        return '1024x1024';
    }

    // unknown / flux-kontext — возвращаем null, используем settings.size.
    return null;
}

/**
 * Разрешённые значения `quality` для модели. Возвращает null если параметр
 * не поддерживается и его не нужно передавать.
 */
export function normalizeQualityForModel(userQuality, modelKind) {
    const q = String(userQuality || '').toLowerCase().trim();

    if (isGptImageFamily(modelKind)) {
        // gpt-image-*: low / medium / high / auto
        const allowed = new Set(['low', 'medium', 'high', 'auto']);
        if (allowed.has(q)) return q;
        // UI quality values standard/hd use the provider's high quality mode.
        if (q === 'hd') return 'high';
        if (q === 'standard') return 'medium';
        return 'auto';
    }

    if (modelKind === 'dall-e-3') {
        const allowed = new Set(['standard', 'hd']);
        return allowed.has(q) ? q : 'standard';
    }

    if (modelKind === 'dall-e-2') {
        return 'standard'; // единственное валидное значение
    }

    // unknown — передаём как есть, пусть прокси решает.
    return q || null;
}
