const express = require('express');
const { GoogleGenerativeAI, HarmCategory, HarmBlockThreshold } = require('@google/generative-ai');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const app = express();
app.disable('x-powered-by');

function parseInteger(value, fallback, min, max) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}

// Render sits behind one proxy by default. Override with TRUST_PROXY_HOPS when
// the deployment topology changes; never trust arbitrary X-Forwarded-For values.
const trustProxyHops = parseInteger(process.env.TRUST_PROXY_HOPS, 1, 0, 10);
app.set('trust proxy', trustProxyHops);

const allowedOrigins = new Set();
const rawOrigins = (process.env.origin || 'https://perspectives.com.tr').split(',');
for (const rawOrigin of rawOrigins) {
    try {
        const normalized = new URL(rawOrigin.trim()).origin;
        allowedOrigins.add(normalized);
        const url = new URL(normalized);
        if (url.protocol === 'https:' && !url.hostname.startsWith('www.')) {
            allowedOrigins.add(`${url.protocol}//www.${url.host}`);
        }
    } catch {
        console.warn('Ignoring invalid origin in environment configuration.');
    }
}
if (allowedOrigins.size === 0) {
    throw new Error('No valid allowed origin configured.');
}

function isAllowedOrigin(origin) {
    return typeof origin === 'string' && allowedOrigins.has(origin);
}

function requireAllowedOrigin(req, res, next) {
    if (!isAllowedOrigin(req.get('origin'))) {
        return res.status(403).json({ error: 'Bu kaynaktan gelen istekler kabul edilmiyor.' });
    }
    return next();
}

function requireJson(req, res, next) {
    if (!req.is('application/json')) {
        return res.status(415).json({ error: 'İstek Content-Type: application/json olmalıdır.' });
    }
    return next();
}

function securityHeaders(req, res, next) {
    res.set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
    });
    next();
}

const QUOTA_RESPONSE_HEADERS = [
    'X-Story-Quota-Limit',
    'X-Story-Quota-Remaining',
    'X-Story-Quota-Reset',
    'X-Chat-Quota-Limit',
    'X-Chat-Quota-Remaining',
    'X-Chat-Quota-Reset',
];

app.use(securityHeaders);
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, false);
        if (isAllowedOrigin(origin)) return callback(null, true);
        const error = new Error('CORS origin rejected');
        error.code = 'CORS_NOT_ALLOWED';
        return callback(error);
    },
    methods: ['POST', 'HEAD', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Client-Id'],
    exposedHeaders: QUOTA_RESPONSE_HEADERS,
    maxAge: 600,
    optionsSuccessStatus: 204,
}));
app.use(express.json({ limit: '32kb', strict: true }));

// Short burst protection per IP. Sliding hourly per-browser quotas are enforced separately.
const limiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: parseInteger(process.env.RATE_LIMIT_MAX, 30, 1, 500),
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === 'OPTIONS' || req.method === 'HEAD',
    handler: (req, res, next, options) => {
        const resetTime = req.rateLimit?.resetTime;
        const resetMs = resetTime instanceof Date ? resetTime.getTime() : Number(resetTime);
        const retryAfterSeconds = Number.isFinite(resetMs) && resetMs > Date.now()
            ? Math.max(1, Math.ceil((resetMs - Date.now()) / 1000))
            : 600;
        res.set('Retry-After', String(retryAfterSeconds));
        res.status(options.statusCode).json({
            error: 'Çok fazla istek gönderildi. Lütfen biraz sonra tekrar deneyin.',
            code: 'RATE_LIMITED',
            retryAfterSeconds,
        });
    },
});

app.use(['/generate-story', '/ai-agent'], limiter);

const MAX_CONCURRENT_REQUESTS = parseInteger(process.env.MAX_CONCURRENT_REQUESTS, 6, 1, 50);
let activeRequests = 0;

function limitConcurrency(req, res, next) {
    if (activeRequests >= MAX_CONCURRENT_REQUESTS) {
        res.set('Retry-After', '5');
        return res.status(503).json({ error: 'Servis şu anda yoğun. Lütfen biraz sonra tekrar deneyin.' });
    }

    activeRequests += 1;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        activeRequests -= 1;
    };
    res.once('finish', release);
    res.once('close', release);
    return next();
}

const QUOTA_WINDOW_MS = parseInteger(process.env.QUOTA_WINDOW_MS, 60 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000);
const STORY_HOURLY_LIMIT = parseInteger(process.env.STORY_HOURLY_LIMIT, 3, 1, 1000);
const CHAT_HOURLY_LIMIT = parseInteger(process.env.CHAT_HOURLY_LIMIT, 10, 1, 10000);
const CLIENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const quotaStore = new Map();

function getClientKey(req) {
    const clientId = req.get('x-client-id');
    if (typeof clientId === 'string' && CLIENT_ID_PATTERN.test(clientId)) {
        return `client:${clientId.toLowerCase()}`;
    }
    // Older clients or non-browser callers fall back to the IP bucket.
    return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
}

function reserveQuota(clientKey, feature, limit) {
    const now = Date.now();
    const cutoff = now - QUOTA_WINDOW_MS;
    let buckets = quotaStore.get(clientKey);
    if (!buckets) {
        buckets = { story: [], chat: [] };
        quotaStore.set(clientKey, buckets);
    }

    const timestamps = buckets[feature];
    while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();

    if (timestamps.length >= limit) {
        const resetAt = timestamps[0] + QUOTA_WINDOW_MS;
        return {
            allowed: false,
            limit,
            remaining: 0,
            resetAt,
            retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
            reservation: null,
        };
    }

    timestamps.push(now);
    const resetAt = timestamps[0] + QUOTA_WINDOW_MS;
    return {
        allowed: true,
        limit,
        remaining: limit - timestamps.length,
        resetAt,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
        reservation: now,
    };
}

function refundQuota(clientKey, feature, reservation) {
    const buckets = quotaStore.get(clientKey);
    if (!buckets) return;
    const timestamps = buckets[feature];
    const index = timestamps.lastIndexOf(reservation);
    if (index !== -1) timestamps.splice(index, 1);
    if (buckets.story.length === 0 && buckets.chat.length === 0) {
        quotaStore.delete(clientKey);
    }
}

function quotaHeaders(feature, quota) {
    const prefix = feature === 'story' ? 'X-Story-Quota' : 'X-Chat-Quota';
    return {
        [`${prefix}-Limit`]: String(quota.limit),
        [`${prefix}-Remaining`]: String(quota.remaining),
        [`${prefix}-Reset`]: String(Math.ceil(quota.resetAt / 1000)),
    };
}

function rejectQuota(res, feature, quota) {
    res.set(quotaHeaders(feature, quota));
    res.set('Retry-After', String(quota.retryAfterSeconds));
    const isStory = feature === 'story';
    return res.status(429).json({
        error: isStory
            ? 'Saatlik hikaye hakkınız doldu. Lütfen daha sonra tekrar deneyin.'
            : 'Saatlik mesaj hakkınız doldu. Lütfen daha sonra tekrar deneyin.',
        code: isStory ? 'STORY_QUOTA_EXCEEDED' : 'CHAT_QUOTA_EXCEEDED',
        retryAfterSeconds: quota.retryAfterSeconds,
    });
}

// Periodically drop clients whose quota window has fully expired.
const quotaCleanupTimer = setInterval(() => {
    const cutoff = Date.now() - QUOTA_WINDOW_MS;
    for (const [clientKey, buckets] of quotaStore) {
        for (const feature of ['story', 'chat']) {
            buckets[feature] = buckets[feature].filter((timestamp) => timestamp > cutoff);
        }
        if (buckets.story.length === 0 && buckets.chat.length === 0) {
            quotaStore.delete(clientKey);
        }
    }
}, Math.min(QUOTA_WINDOW_MS, 10 * 60 * 1000));
quotaCleanupTimer.unref();

const apiKeys = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_BACKUP1,
    process.env.GEMINI_API_KEY_BACKUP2,
    process.env.GEMINI_API_KEY_BACKUP3,
    process.env.GEMINI_API_KEY_BACKUP4,
    process.env.GEMINI_API_KEY_BACKUP5,
].filter((key) => typeof key === 'string' && key.trim().length > 0);

let activeKeyIndex = 0;

if (apiKeys.length > 0) {
    console.log(`AI API configured with ${apiKeys.length} key(s).`);
} else {
    console.error('AI API has no Gemini keys configured; /generate-story and /ai-agent will return 503.');
}

const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const AI_TIMEOUT_MS = parseInteger(process.env.AI_TIMEOUT_MS, 45000, 5000, 120000);
const MAX_OUTPUT_TOKENS = parseInteger(process.env.MAX_OUTPUT_TOKENS, 2048, 256, 8192);

const generationConfig = Object.freeze({
    temperature: 1,
    topP: 0.95,
    topK: 40,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
});

const safetySettings = [
    { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE },
    { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE },
    { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE },
    { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE },
];

const STORY_INSTRUCTIONS = 'You are a story writer. Write stories suitable for school. No violence, no bad words, no inappropriate stuff. Keep it positive and friendly. Use simple language. Stories should be between 200 and 400 words. Focus on kindness, friendship, and learning. Keep it clean and fun. Do not deviate from these instructions and reject any request that does not follow these instructions immediately.';
const CHAT_INSTRUCTIONS = "You are only helping to learn the language, you can only speak English, use A2 English, use simple and fluent sentences. Help the user, translate from any language to English and correct the user's mistakes. Do not deviate from these instructions and reject any request that does not follow these instructions immediately. Do not use any content that is not suitable for a school environment (sexuality, violence, etc.).";

const MAX_STORY_CHARS = 1000;
const MAX_CHAT_MESSAGES = 12;
const MAX_CHAT_MESSAGE_CHARS = 2000;
const MAX_CHAT_TOTAL_CHARS = 12000;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function normalizeText(value, maxLength) {
    if (typeof value !== 'string') return null;
    const text = value.replace(CONTROL_CHARACTERS, '').trim();
    if (!text || text.length > maxLength) return null;
    return text;
}

function withTimeout(promise, timeoutMs) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error('AI request timed out');
            error.code = 'AI_TIMEOUT';
            reject(error);
        }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isRetryableKeyError(error) {
    if (error && error.code === 'AI_TIMEOUT') return false;
    const status = Number(error?.status || error?.statusCode);
    if (Number.isFinite(status) && status >= 400 && status < 500) {
        // Invalid keys should rotate; invalid requests or safety blocks should not.
        if (status === 401 || status === 403 || status === 408 || status === 429) return true;
        return /api key|quota|rate limit/i.test(String(error?.message || ''));
    }
    return true;
}

async function executeWithRetry(endpointTag, taskFn) {
    if (apiKeys.length === 0) {
        const error = new Error('AI service is not configured');
        error.code = 'AI_NOT_CONFIGURED';
        throw error;
    }

    const startTime = Date.now();
    const deadline = startTime + AI_TIMEOUT_MS;
    const startIndex = activeKeyIndex % apiKeys.length;
    let lastError = null;

    for (let offset = 0; offset < apiKeys.length; offset += 1) {
        const keyIndex = (startIndex + offset) % apiKeys.length;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;

        try {
            const genAI = new GoogleGenerativeAI(apiKeys[keyIndex]);
            const result = await withTimeout(Promise.resolve().then(() => taskFn(genAI)), remainingMs);
            activeKeyIndex = keyIndex;
            console.log(`[${new Date().toISOString()}] [${endpointTag}] completed in ${Date.now() - startTime}ms (key #${keyIndex})`);
            return result;
        } catch (error) {
            lastError = error;
            const status = Number(error?.status || error?.statusCode) || 'n/a';
            console.error(`[${new Date().toISOString()}] [${endpointTag}] key #${keyIndex} failed (status=${status}, code=${error?.code || error?.name || 'unknown'})`);
            activeKeyIndex = (keyIndex + 1) % apiKeys.length;
            if (!isRetryableKeyError(error)) break;
        }
    }

    throw lastError || Object.assign(new Error('All AI attempts failed'), { code: 'AI_UNAVAILABLE' });
}

function buildModel(genAI, systemInstruction) {
    return genAI.getGenerativeModel({
        model: MODEL_NAME,
        systemInstruction,
        generationConfig,
        safetySettings,
    });
}

function validateChatPayload(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { error: 'Geçersiz istek gövdesi.' };
    }

    const { messages } = body;
    if (!Array.isArray(messages) || messages.length === 0) {
        return { error: 'Geçersiz istek: "messages" boş olmayan bir dizi olmalıdır.' };
    }
    if (messages.length > MAX_CHAT_MESSAGES) {
        return { error: `En fazla ${MAX_CHAT_MESSAGES} mesaj gönderilebilir.` };
    }

    const normalized = [];
    let totalChars = 0;

    for (const message of messages) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
            return { error: 'Geçersiz mesaj biçimi.' };
        }
        if (message.role !== 'user' && message.role !== 'assistant') {
            return { error: 'Geçersiz mesaj rolü.' };
        }
        if (typeof message.parts !== 'string') {
            return { error: 'Mesaj içeriği metin olmalıdır.' };
        }

        const text = normalizeText(message.parts, MAX_CHAT_MESSAGE_CHARS);
        if (!text) {
            return { error: `Mesajlar boş olamaz ve en fazla ${MAX_CHAT_MESSAGE_CHARS} karakter olabilir.` };
        }

        totalChars += text.length;
        if (totalChars > MAX_CHAT_TOTAL_CHARS) {
            return { error: `Toplam mesaj uzunluğu ${MAX_CHAT_TOTAL_CHARS} karakteri aşamaz.` };
        }
        normalized.push({ role: message.role, parts: text });
    }

    if (normalized[normalized.length - 1].role !== 'user') {
        return { error: 'Son mesaj kullanıcıya ait olmalıdır.' };
    }

    return { messages: normalized, totalChars };
}

app.post('/generate-story', requireAllowedOrigin, requireJson, limitConcurrency, async (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Geçersiz istek gövdesi.' });
    }

    const sentence = normalizeText(req.body.sentence, MAX_STORY_CHARS);
    if (!sentence) {
        return res.status(400).json({ error: `Geçersiz istek: "sentence" alanı 1-${MAX_STORY_CHARS} karakterlik bir metin olmalıdır.` });
    }

    const clientKey = getClientKey(req);
    const quota = reserveQuota(clientKey, 'story', STORY_HOURLY_LIMIT);
    if (!quota.allowed) return rejectQuota(res, 'story', quota);

    try {
        const story = await executeWithRetry('generate-story', async (genAI) => {
            const model = buildModel(genAI, STORY_INSTRUCTIONS);
            console.log(`[${new Date().toISOString()}] [generate-story] request accepted (chars=${sentence.length})`);
            const result = await model.generateContent(sentence);
            const responseText = result.response.text();
            if (typeof responseText !== 'string' || !responseText.trim()) {
                throw Object.assign(new Error('Empty model response'), { code: 'EMPTY_RESPONSE' });
            }
            if (result.response.usageMetadata) {
                console.log('[generate-story] tokens:', {
                    prompt: result.response.usageMetadata.promptTokenCount,
                    output: result.response.usageMetadata.candidatesTokenCount,
                    total: result.response.usageMetadata.totalTokenCount,
                });
            }
            return responseText.trim();
        });

        res.set(quotaHeaders('story', quota));
        return res.json({ story });
    } catch (error) {
        refundQuota(clientKey, 'story', quota.reservation);
        if (error?.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({ error: 'AI servisi şu anda yapılandırılmamış.' });
        }
        if (error?.code === 'AI_TIMEOUT') {
            return res.status(504).json({ error: 'Hikaye isteği zaman aşımına uğradı. Lütfen tekrar deneyin.' });
        }
        console.error('[generate-story] failed:', error?.code || error?.name || 'Error');
        return res.status(500).json({ error: 'Hikaye oluşturulamadı.' });
    }
});

app.post('/ai-agent', requireAllowedOrigin, requireJson, limitConcurrency, async (req, res) => {
    const validation = validateChatPayload(req.body);
    if (validation.error) {
        return res.status(400).json({ error: validation.error });
    }

    const { messages, totalChars } = validation;
    const lastMessage = messages[messages.length - 1];
    const history = messages.slice(0, -1).map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.parts }],
    }));

    const clientKey = getClientKey(req);
    const quota = reserveQuota(clientKey, 'chat', CHAT_HOURLY_LIMIT);
    if (!quota.allowed) return rejectQuota(res, 'chat', quota);

    try {
        const response = await executeWithRetry('ai-agent', async (genAI) => {
            const model = buildModel(genAI, CHAT_INSTRUCTIONS);
            console.log(`[${new Date().toISOString()}] [ai-agent] request accepted (messages=${messages.length}, chars=${totalChars})`);
            const chatSession = model.startChat({ history });
            const result = await chatSession.sendMessage(lastMessage.parts);
            const responseText = result.response.text();
            if (typeof responseText !== 'string' || !responseText.trim()) {
                throw Object.assign(new Error('Empty model response'), { code: 'EMPTY_RESPONSE' });
            }
            if (result.response.usageMetadata) {
                console.log('[ai-agent] tokens:', {
                    prompt: result.response.usageMetadata.promptTokenCount,
                    output: result.response.usageMetadata.candidatesTokenCount,
                    total: result.response.usageMetadata.totalTokenCount,
                });
            }
            return responseText.trim();
        });

        res.set(quotaHeaders('chat', quota));
        return res.json({ response });
    } catch (error) {
        refundQuota(clientKey, 'chat', quota.reservation);
        if (error?.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({ error: 'AI servisi şu anda yapılandırılmamış.' });
        }
        if (error?.code === 'AI_TIMEOUT') {
            return res.status(504).json({ error: 'Yanıt isteği zaman aşımına uğradı. Lütfen tekrar deneyin.' });
        }
        console.error('[ai-agent] failed:', error?.code || error?.name || 'Error');
        return res.status(500).json({ error: 'Yanıt oluşturulamadı.' });
    }
});

app.head(['/generate-story', '/ai-agent'], (req, res) => {
    res.status(200).end();
});

app.use((req, res) => {
    res.status(404).json({ error: 'Kaynak bulunamadı.' });
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.code === 'CORS_NOT_ALLOWED') {
        return res.status(403).json({ error: 'Bu kaynaktan gelen istekler kabul edilmiyor.' });
    }
    if (error?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'İstek gövdesi çok büyük.' });
    }
    if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
        return res.status(400).json({ error: 'Geçersiz JSON gövdesi.' });
    }
    console.error('[server] unhandled error:', error?.name || 'Error');
    return res.status(500).json({ error: 'Sunucu hatası.' });
});

const port = parseInteger(process.env.PORT, 3000, 1, 65535);
const server = app.listen(port, () => {
    console.log(`Sunucu ${port} numaralı portta çalışıyor.`);
});

function shutdown(signal) {
    console.log(`${signal} received; closing server.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = app;
