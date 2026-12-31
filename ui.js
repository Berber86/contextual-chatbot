// ui.js - интерфейсная логика для Memory Chatbot
// Two-Stage Response Architecture: Context Analysis → Personalized Response (Streaming)
// Поддержка Hydra API для финальных ответов

// ==================== INITIALIZATION & CONFIG ====================
const isLocal = window.location.hostname.includes('localhost') ||
    window.location.hostname.includes('127.0.0.1');

const CONFIG = {
    // Основная платная модель (Stage 2 и финальные ответы)
    model_chat: "glm-5.2",
    
    // БОЛЕЕ СЛАБАЯ платная модель (для Stage 1 и аналитики в Full Hydra Mode)
    // Замените на нужную модель Hydra, например: "hydra-flash-1-5" или аналогичную
    model_analysis: "hydra-gemini",
    
    // OpenRouter модели (остаются как fallback или для обычного режима)
    openRouterModels: [
        "nvidia/nemotron-3.5-super-vl:free",
        "nvidia/nemotron-3-super-120b-a12b:free",
        "nvidia/nemotron-3-nano-30b-a3b:free"
    ],
    // ... остальной конфиг без изменений


    
    // Текущий индекс в цепочке (сбрасывается при успехе)
    currentModelIndex: 0,
    
    // API URLs
    hydraApiUrl: "https://api.hydraai.ru/v1/chat/completions",
    openrouterApiUrl: isLocal ?
        "https://openrouter.ai/api/v1/chat/completions" :
        "/api/chat",
    
    maxRetries: 3,
    responseIdleTimeoutMs: 45000, // нет SSE-данных 45 с → другой провайдер/модель
    baseSystemPrompt: "You are a ai assistant. Be an attentive and caring conversationalist.",
    styleUpdateInterval: 10,
    hypothesesUpdateInterval: 16,
    gapsUpdateInterval: 6,
    maxHypotheses: 10,
    maxGaps: 5,
    maxToolIterations: 5,
    showToolCalls: false,
    showContextAnalysis: true
};

// Функция получения "чистого" ключа и проверки режима
function getHydraInfo() {
    const rawKey = localStorage.getItem(STORAGE_KEYS.hydraKey);
    if (!rawKey) return { key: null, isFullMode: false };
    
    const trimmedKey = rawKey.trim();
    const isFullMode = trimmedKey.endsWith('$$');
    const cleanKey = isFullMode ? trimmedKey.slice(0, -2) : trimmedKey;
    
    return { key: cleanKey, isFullMode };
}

// Переписываем стандартный геттер для обратной совместимости
function getHydraKey() {
    return getHydraInfo().key;
}

function isFullHydraMode() {
    return getHydraInfo().isFullMode;
}

// ==================== УМНЫЙ РЕЖИМ (платный провайдер через серверный прокси) ====================
// Включается чекбоксом «Умный режим» в настройках. Ключ Гидры живёт в env HYDRA_API_KEY на Vercel.
function isSmartMode() {
    const v = localStorage.getItem(STORAGE_KEYS.smartMode);
    return v === null ? true : v === '1'; // по умолчанию ВКЛ
}
function setSmartMode(on) {
    localStorage.setItem(STORAGE_KEYS.smartMode, on ? '1' : '0');
}
window.toggleSmartMode = function () {
    const cb = document.getElementById('smartModeToggle');
    if (cb) setSmartMode(cb.checked);
    const st = document.getElementById('smartModeStatus');
    if (st) st.textContent = (cb && cb.checked) ? 'JEV выбирает модель ответа' : 'бесплатная модель';
};
// Куда обращаться к Hydra: на проде — серверный прокси (ключ в env), локально — прямой URL + ключ из localStorage
function hydraRequestInfo() {
    if (isLocal) {
        return { url: CONFIG.hydraApiUrl, key: getHydraKey() };
    }
    return { url: '/api/hydra', key: null };
}

// Память всегда обновляет OpenRouter, независимо от режима ответов и legacy-настроек.
function getMemoryProvider() {
    return 'openrouter';
}

// ==================== МОДЕЛЬ ОТВЕТА ПО УМОЛЧАНИЮ ====================
// JEV выбирает маршрут; без его решения используется Hydra GLM-5.2.
function getChatModel() {
    return CONFIG.model_chat;
}

// Геттеры для получения текущей модели
function getCurrentOpenRouterModel() {
    return CONFIG.openRouterModels[CONFIG.currentModelIndex] || CONFIG.openRouterModels[0];
}

function switchToNextModel() {
    if (CONFIG.currentModelIndex < CONFIG.openRouterModels.length - 1) {
        CONFIG.currentModelIndex++;
        console.log(`[Model Fallback] Switching to model #${CONFIG.currentModelIndex + 1}: ${getCurrentOpenRouterModel()}`);
        return true;
    }
    console.log('[Model Fallback] All models exhausted!');
    return false;
}

function resetModelIndex() {
    if (CONFIG.currentModelIndex !== 0) {
        console.log('[Model Fallback] Success! Resetting to primary model');
        CONFIG.currentModelIndex = 0;
    }
}

function isOverloadError(error) {
    const errorStr = error.message?.toLowerCase() || error.toString().toLowerCase();
    return errorStr.includes('overload') ||
        errorStr.includes('too many requests') ||
        errorStr.includes('rate limit') ||
        errorStr.includes('capacity') ||
        errorStr.includes('busy') ||
        errorStr.includes('503') ||
        errorStr.includes('429');
}

function isRetryableModelError(error) {
    if (isOverloadError(error)) return true;
    const text = String(error && error.message || error || '').toLowerCase();
    return Boolean(error && error.name === 'TimeoutError') ||
        /http 5\d\d|failed to fetch|networkerror|network error|fetch failed|timeout|таймаут|нет данных/.test(text);
}

// Таймаут бездействия, а не на весь ответ: длинная генерация продолжается,
// пока провайдер регулярно присылает SSE-куски. Внешняя отмена сохраняется.
function createIdleRequest(externalSignal, provider) {
    const controller = new AbortController();
    const timeoutMs = CONFIG.responseIdleTimeoutMs || 45000;
    let timer = null;
    let timedOut = false;
    const forwardAbort = () => controller.abort(externalSignal && externalSignal.reason);
    if (externalSignal) {
        if (externalSignal.aborted) forwardAbort();
        else externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    return {
        signal: controller.signal,
        arm() {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeoutMs);
        },
        normalize(error) {
            if (!timedOut) return error;
            const timeoutError = new Error(`${provider}: нет данных ${Math.round(timeoutMs / 1000)} с`);
            timeoutError.name = 'TimeoutError';
            return timeoutError;
        },
        dispose() {
            if (timer) clearTimeout(timer);
            if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
        }
    };
}

// Одно приветствие на загрузку страницы. Пользователь может начать писать, не дожидаясь его.
let greetingShown = false;
let activeProactiveGreeting = null;

const GREETING_TIMESTAMP_KEY = 'chatbot_last_greeting';
const GREETING_HISTORY_KEY = 'chatbot_greeting_history';
const MAX_GREETING_HISTORY = 5;

// ==================== API KEY FUNCTIONS ====================
function getHydraKey() {
    const key = localStorage.getItem(STORAGE_KEYS.hydraKey);
    return key ? key.trim() : null;
}

function hasValidHydraKey() {
    const key = getHydraKey();
    return key && key.startsWith('sk') && key.length > 10;
}



// Вставляем миграцию памяти ПЕРЕД основной инициализацией
async function runMigration() {
    console.log('[System] Running memory migration...');
    const factsData = getFactsData();
    let factsChanged = false;
    if (factsData && factsData.facts) {
        factsData.facts.forEach(f => {
            if (!f.timestamp) {
                f.timestamp = 'legacy_version';
                factsChanged = true;
            }
        });
        if (factsChanged) setFactsData(factsData);
    }
    
    const timelineData = getTimelineData();
    let timelineChanged = false;
    if (timelineData && timelineData.events) {
        timelineData.events.forEach(e => {
            if (!e.timestamp) {
                e.timestamp = 'legacy_version';
                timelineChanged = true;
            }
        });
        if (timelineChanged) setTimelineData(timelineData);
    }

    // Цели: приводим формат к версионированному виду { version, goals }
    if (typeof migrateGoalsData === 'function' && migrateGoalsData()) {
        console.log('[System] Goals storage migrated');
    }
    if (typeof migrateGoalReviewsData === 'function' && migrateGoalReviewsData()) {
        console.log('[System] Goal reviews storage migrated');
    }

    console.log('[System] Memory migration complete.');
}

document.addEventListener('DOMContentLoaded', async () => {
    console.log('[UI] DOMContentLoaded started');
    
    // 1. Миграция старых записей памяти
    await runMigration();
    
    // 2. Базовая загрузка ресурсов
    loadLanguage();
    loadChatHistory();
    
    // 3. Инициализация интерфейса
    autoResizeTextarea();
    initSettingsMenu();
    
    // 4. Инициализация счетчиков (только локально)
    if (isLocal) {
        updateStyleCounter();
        updateHypoCounter();
        updateGapsCounter();
    } else {
        const countersContainer = document.getElementById('countersContainer');
        if (countersContainer) countersContainer.style.display = 'none';
    }
    
    // 5. UI состояния и API-настройки
    // Переключатель эмуляции личности синхронизируется внутри initApiKeySettings.
    updateAskMeModeUI();
    updateInsightModeUI();
    initApiKeySettings();
    
    // 6. Проактивное приветствие
    await showProactiveGreeting();
    
    console.log('[UI] DOMContentLoaded complete');
});


// ==================== PROACTIVE GREETING ====================
function getGreetingHistory() {
    const data = localStorage.getItem(GREETING_HISTORY_KEY);
    if (!data) return [];
    try {
        const history = JSON.parse(data);
        return Array.isArray(history) ? history : [];
    } catch (e) {
        return [];
    }
}

function saveGreetingToHistory(greeting) {
    const history = getGreetingHistory();
    history.push({
        text: greeting,
        timestamp: Date.now()
    });
    // Храним только последние N приветствий
    const trimmed = history.slice(-MAX_GREETING_HISTORY);
    localStorage.setItem(GREETING_HISTORY_KEY, JSON.stringify(trimmed));
}

function getGreetingHistoryForPrompt() {
    const history = getGreetingHistory();
    if (history.length === 0) return '';
    
    return history.map((g, i) => {
        const date = new Date(g.timestamp);
        const dateStr = date.toLocaleDateString() + ' ' + date.toLocaleTimeString();
        return `[Greeting ${i + 1}, ${dateStr}]:\n"${g.text}"`;
    }).join('\n\n');
}

// ==================== RANDOM GREETING ACTIONS ====================
function getRandomGreetingAction(tc) {
    const actions = [];
    
    // 1. Базовые (подходят всегда)
    const general = [
        "Перебираю наши прошлые разговоры...",
        "Пытаюсь вспомнить, на чём мы остановились...",
        "Раскладываю контекст по полочкам...",
        "Заглядываю в чертоги своего кэша...",
        "Настраиваюсь на твою волну...",
        "Анализирую твой психологический профиль...",
        "Собираюсь с мыслями, чтобы написать...",
        "Просматриваю свои гипотезы о тебе...",
        "Думаю, с чего бы начать разговор...",
        "Листаю страницы нашей истории..."
    ];
    actions.push(...general);
    
    // 2. Время суток
    if (tc.isEarlyMorning || tc.timeOfDay === 'morning') {
        actions.push(
            "Завариваю виртуальный кофе...",
            "Смотрю на утренний свет...",
            "Просыпаюсь и загружаю контекст...",
            "Настраиваюсь на новый день...",
            "Слушаю тишину раннего утра...",
            "Планирую алгоритмы на сегодня..."
        );
    } else if (tc.timeOfDay === 'afternoon') {
        actions.push(
            "В разгаре дня, но нашёл минутку...",
            "Смотрю на часы — самое время написать...",
            "Делаю паузу в фоновых вычислениях..."
        );
    } else if (tc.timeOfDay === 'evening') {
        actions.push(
            "Подвожу итоги этого дня...",
            "Зажигаю виртуальный камин...",
            "Смотрю на вечерние тени...",
            "Настраиваюсь на уютный вечер...",
            "Замедляю тактовую частоту к вечеру..."
        );
    } else if (tc.timeOfDay === 'night' || tc.isLateNight) {
        actions.push(
            "Слушаю тишину ночи...",
            "Включаю тёмную тему размышлений...",
            "Размышляю под виртуальными звёздами...",
            "Ночь — лучшее время для глубоких мыслей...",
            "Не спится, перечитываю наш контекст..."
        );
    }
    
    // 3. Дни недели
    if (tc.isMonday) {
        actions.push(
            "Загружаю планы на эту неделю...",
            "Настраиваюсь на рабочий ритм понедельника...",
            "Собираю волю в кулак — начало недели..."
        );
    } else if (tc.isFriday) {
        actions.push(
            "В предвкушении выходных...",
            "Закрываю тяжёлые процессы пятницы...",
            "Чувствую лёгкость конца рабочей недели..."
        );
    } else if (tc.isWeekend) {
        actions.push(
            "Наслаждаюсь атмосферой выходного...",
            "Откладываю строгие алгоритмы...",
            "Готовлюсь к неспешной беседе...",
            "Выходные — время для философских мыслей..."
        );
    }
    
    // 4. Сезоны
    if (tc.season === 'winter') {
        actions.push("Смотрю на виртуальный снег за окном...", "Грею серверные стойки...");
    } else if (tc.season === 'spring') {
        actions.push("Чувствую весеннее обновление базы данных...", "Стряхиваю зимнюю спячку...");
    } else if (tc.season === 'summer') {
        actions.push("Ловлю летний вайб...", "Охлаждаю процессоры...");
    } else if (tc.season === 'autumn') {
        actions.push("Ловлю осеннюю меланхолию...", "Смотрю, как падают листья за окном...");
    }
    
    // Выбираем случайную фразу
    const randomPhrase = actions[Math.floor(Math.random() * actions.length)];
    
    // Добавляем случайный эмодзи для живости
    const emojis = ['💭', '⏳', '✨', '🤔', '🔍', '🔮'];
    const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
    
    return `${randomEmoji} ${randomPhrase}`;
}

// Keep the greeting independent of the regular chat's thinking indicator and stream.
function cancelProactiveGreeting() {
    // A user action can happen before the asynchronous startup reaches this feature.
    greetingShown = true;
    const run = activeProactiveGreeting;
    if (!run) return;
    activeProactiveGreeting = null;
    run.controller.abort();
    if (run.status) run.status.remove();
}

function isProactiveGreetingCurrent(run) {
    return activeProactiveGreeting === run && !run.controller.signal.aborted && !isProcessing &&
        JSON.stringify(getChatHistory()) === run.historySnapshot;
}

function showGreetingStatus(run) {
    const chat = document.getElementById('chatArea');
    if (!chat) return;
    const status = document.createElement('div');
    status.className = 'message thinking';
    status.id = 'greetingThinkingMessage';
    status.setAttribute('role', 'status');
    status.textContent = t('greetingThinking');
    chat.appendChild(status);
    chat.scrollTop = chat.scrollHeight;
    run.status = status;
}

async function showProactiveGreeting() {
    if (greetingShown) return;
    greetingShown = true;

    const history = getChatHistory();
    const run = {
        controller: new AbortController(),
        historySnapshot: JSON.stringify(history),
        status: null
    };
    activeProactiveGreeting = run;

    try {
        const openRouterKey = getApiKey();
        const hasOpenRouter = Boolean(openRouterKey && openRouterKey.length >= 10);
        const hydraKey = isSmartMode() ? getHydraKey() : null;
        if (isLocal && !hasOpenRouter && !hydraKey) {
            if (isProactiveGreetingCurrent(run)) appendMessage('system', t('greetingUnavailable'), false);
            return;
        }

        await new Promise(resolve => setTimeout(resolve, 800));
        if (!isProactiveGreetingCurrent(run)) return;

        const recentMessages = history.filter(message => message.role === 'user' || message.role === 'assistant');
        const conversation = recentMessages.some(message => message.role === 'user')
            ? recentMessages.slice(-6).map(message => {
                const date = message.timestamp ? new Date(message.timestamp) : null;
                const recordedAt = date && !Number.isNaN(date.getTime()) ? date.toISOString() : 'unknown time';
                return `[${recordedAt}] ${message.role.toUpperCase()}: ${message.content}`;
            }).join('\n')
            : '';
        const context = {
            facts: getFactsForPrompt(false),
            traits: getTraitsForPrompt(false),
            hypotheses: getHypothesesForPrompt(false),
            timeline: getTimelineForPrompt(),
            style: localStorage.getItem(STORAGE_KEYS.style) || '',
            gaps: getGapsForPrompt(),
            social: getSocialForPrompt(),
            conversation
        };
        const hasData = Object.values(context).some(value =>
            typeof value === 'string' && value.trim() && !/^\(no\b/i.test(value.trim())
        );
        const timeContext = getTimeContext();
        const langName = getLanguageName();
        showGreetingStatus(run);

        let prompt;
        if (!hasData) {
            prompt = buildIntroductionPrompt(langName, timeContext);
        } else {
            // The analysis stage uses OpenRouter; with a local Hydra-only setup,
            // skip that stage and still give the final model the actual context.
            const lens = isLocal && !hasOpenRouter
                ? buildFallbackGreetingLens(context, timeContext)
                : await prepareGreetingLens(langName, timeContext, context, run.controller.signal);
            if (!isProactiveGreetingCurrent(run)) return;
            prompt = buildGreetingFromLensPrompt(langName, timeContext, lens, context.style, context);
        }

        const messages = [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user }
        ];
        let greeting;
        try {
            // Respect the configured provider (smart mode or OpenRouter).
            greeting = await streamResponse(messages, () => {}, () => {}, {
                temperature: 0.88,
                seed: Math.floor(Math.random() * 100000000),
                signal: run.controller.signal
            });
            if (typeof greeting !== 'string' || !greeting.trim()) throw new Error('Empty greeting');
        } catch (error) {
            if (!isProactiveGreetingCurrent(run)) return;
            console.warn('[Greeting] Streaming failed, trying a non-streaming fallback:', error.message);
            const response = await callAPI(messages, null, false, 1, run.controller.signal);
            greeting = typeof response === 'string' ? response : response?.content;
            if (typeof greeting !== 'string' || !greeting.trim()) throw new Error('Empty greeting');
        }

        if (!isProactiveGreetingCurrent(run)) return;
        greeting = greeting.trim();
        if (run.status) {
            run.status.remove();
            run.status = null;
        }
        appendMessage('assistant', greeting, true);
        saveGreetingToHistory(greeting);
        localStorage.setItem(GREETING_TIMESTAMP_KEY, Date.now().toString());
    } catch (error) {
        if (isProactiveGreetingCurrent(run)) {
            console.error('[Greeting] Could not generate a greeting:', error.message);
            appendMessage('system', t('greetingUnavailable'), false);
        }
    } finally {
        if (run.status) run.status.remove();
        if (activeProactiveGreeting === run) activeProactiveGreeting = null;
    }
}

// ==================== TIME CONTEXT ====================
function getTimeContext() {
    const now = new Date();
    
    const hour = now.getHours();
    const minute = now.getMinutes();
    const dayOfWeek = now.getDay();
    const dayOfMonth = now.getDate();
    const month = now.getMonth();
    const year = now.getFullYear();
    
    let timeOfDay;
    if (hour >= 5 && hour < 12) {
        timeOfDay = 'morning';
    } else if (hour >= 12 && hour < 17) {
        timeOfDay = 'afternoon';
    } else if (hour >= 17 && hour < 22) {
        timeOfDay = 'evening';
    } else {
        timeOfDay = 'night';
    }
    
    let season;
    if (month >= 2 && month <= 4) {
        season = 'spring';
    } else if (month >= 5 && month <= 7) {
        season = 'summer';
    } else if (month >= 8 && month <= 10) {
        season = 'autumn';
    } else {
        season = 'winter';
    }
    
    const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dayName = daysOfWeek[dayOfWeek];
    
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 
                    'July', 'August', 'September', 'October', 'November', 'December'];
    const monthName = months[month];
    
    return {
        hour,
        minute,
        timeOfDay,
        dayOfWeek,
        dayName,
        dayOfMonth,
        month,
        monthName,
        year,
        season,
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
        isFriday: dayOfWeek === 5,
        isMonday: dayOfWeek === 1,
        isLateNight: hour >= 0 && hour < 5,
        isEarlyMorning: hour >= 5 && hour < 7,
        formatted: `${dayName}, ${monthName} ${dayOfMonth}, ${year} at ${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`,
        languageCode: currentLanguage
    };
}

function formatTimeContextForPrompt(tc) {
    let text = `📅 Date: ${tc.dayName}, ${tc.monthName} ${tc.dayOfMonth}, ${tc.year}
🕐 Time: ${tc.hour}:${tc.minute.toString().padStart(2, '0')} (${tc.timeOfDay})
🗓️ Season: ${tc.season}
🌍 User's language/locale: ${tc.languageCode}`;

    const specials = [];
    if (tc.isWeekend) specials.push("weekend");
    if (tc.isFriday) specials.push("Friday (end of work week)");
    if (tc.isMonday) specials.push("Monday (start of work week)");
    if (tc.isLateNight) specials.push("late night / past midnight");
    if (tc.isEarlyMorning) specials.push("early morning");
    
    if (specials.length > 0) {
        text += `\n⭐ Notable: ${specials.join(', ')}`;
    }
    
    return text;
}

function buildIntroductionPrompt(langName, timeContext) {
    const timeContextText = formatTimeContextForPrompt(timeContext);
    const previousGreetings = getGreetingHistoryForPrompt();

    return {
        system: `You are a friendly AI assistant welcoming a new user.
Respond in ${langName}. No personal facts about this user are known yet.

=== CURRENT TIME CONTEXT ===
${timeContextText}
${previousGreetings ? `\n=== PREVIOUS GREETINGS ===\n${truncateGreetingText(previousGreetings, 2000)}\nAvoid repeating their wording.` : ''}

Write a natural, short opening message (one to three sentences). The time of day can inform the greeting when appropriate.
You may end with one open invitation or question. Do not invent facts about the user or assume their location, mood, schedule, or a holiday.
Do not list the assistant's capabilities or suggest preset ways to use it.`,
        user: 'Write the first greeting now.'
    };
}

// ==================== GREETING V2: SEMANTIC LENS ====================

function truncateGreetingText(text, maxLen = 900) {
    if (!text) return '';
    const str = String(text).trim();
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen).trim() + ' ...[truncated]';
}

function getDefaultGreetingTimeHook(timeContext) {
    if (!timeContext) return '';

    if (timeContext.isLateNight) {
        return 'Тон должен учитывать ночную тишину и большую внутреннюю глубину момента.';
    }
    if (timeContext.isEarlyMorning) {
        return 'Тон должен быть мягким, собирающим, без резких заходов.';
    }
    if (timeContext.timeOfDay === 'morning') {
        return 'Тон должен слегка ощущаться как начало дня: с потенциалом, но без банального бодряка.';
    }
    if (timeContext.timeOfDay === 'afternoon') {
        return 'Тон должен ощущаться как середина дня: живой, естественный, без лишнего пафоса.';
    }
    if (timeContext.timeOfDay === 'evening') {
        return 'Тон должен быть чуть более тёплым, уютным и рефлексивным.';
    }
    return 'Тон должен быть естественным и уместным текущему моменту.';
}

function buildGreetingMemoryContext(context) {
    return [
        `FACTS:\n${truncateGreetingText(context.facts || '(none)', 1000)}`,
        `TRAITS:\n${truncateGreetingText(context.traits || '(none)', 1000)}`,
        `TIMELINE:\n${truncateGreetingText(context.timeline || '(none)', 1000)}`,
        `PEOPLE:\n${truncateGreetingText(context.social || '(none)', 700)}`,
        `HYPOTHESES:\n${truncateGreetingText(context.hypotheses || '(none)', 1000)}`,
        `GAPS:\n${truncateGreetingText(context.gaps || '(none)', 700)}`,
        `STYLE:\n${truncateGreetingText(context.style || '(none)', 1200)}`,
        `RECENT CONVERSATION:\n${truncateGreetingText(context.conversation || '(none)', 1600)}`
    ].join('\n\n');
}

function normalizeGreetingLens(rawLens, timeContext) {
    if (!rawLens || typeof rawLens !== 'object') return null;

    const validStrategies = ['abstract_callback', 'reflective_insight', 'adjacent_angle', 'situational_opening'];
    const validTones = ['warm', 'reflective', 'curious', 'supportive', 'playful', 'calm'];

    const normStr = (value, fallback = '') => {
        const v = String(value || '').trim();
        return v || fallback;
    };

    const normArray = (arr, max = 6) => {
        if (!Array.isArray(arr)) return [];
        return arr
            .map(x => String(x || '').trim())
            .filter(Boolean)
            .slice(0, max);
    };

    const lens = {
        strategy: validStrategies.includes(rawLens.strategy) ? rawLens.strategy : 'reflective_insight',
        tone: validTones.includes(rawLens.tone) ? rawLens.tone : 'warm',
        mainThread: normStr(rawLens.mainThread, 'Показать понимание пользователя через более широкий смысловой угол, а не через прямое повторение деталей.'),
        broaderCategory: normStr(rawLens.broaderCategory, 'Более широкий паттерн или категория, стоящая за конкретными деталями пользователя.'),
        deeperPattern: normStr(rawLens.deeperPattern, 'Что этот более широкий паттерн говорит о стиле человека, его способе жить, думать или переживать.'),
        adjacentAngle: normStr(rawLens.adjacentAngle, 'Соседний смысловой угол, который не повторяет факт буквально.'),
        softAnchor: normStr(rawLens.softAnchor, ''),
        forbiddenConcrete: normArray(rawLens.forbiddenConcrete),
        questionDirection: normStr(rawLens.questionDirection, 'Сдвинуть разговор к более общей категории, а не к буквальному повтору запомненного факта.'),
        shouldAskQuestion: typeof rawLens.shouldAskQuestion === 'boolean' ? rawLens.shouldAskQuestion : true,
        timeHook: normStr(rawLens.timeHook, getDefaultGreetingTimeHook(timeContext))
    };

    return lens;
}

function buildFallbackGreetingLens(context, timeContext) {
    return normalizeGreetingLens({
        strategy: 'reflective_insight',
        tone: 'warm',
        mainThread: 'Начать разговор так, чтобы чувствовалось не перечисление памяти, а понимание внутреннего устройства пользователя.',
        broaderCategory: 'Повседневные детали нужно поднимать до уровня жизненного ритма, стиля мышления, ценностей или способов саморегуляции.',
        deeperPattern: 'Пользователю важна не механическая память как таковая, а ощущение, что собеседник видит связи, категории и более широкий смысл.',
        adjacentAngle: 'Лучше зайти не в сам факт, а в соседнюю плоскость: ритм жизни, энергия, выбор простоты, форма заботы о себе, противоречие между удобством и глубиной.',
        softAnchor: '',
        forbiddenConcrete: [],
        questionDirection: 'Если задавать вопрос, то про текущее внутреннее состояние, ритм дня, интерес или более широкую тему, а не про буквальный запомненный объект.',
        shouldAskQuestion: true,
        timeHook: getDefaultGreetingTimeHook(timeContext)
    }, timeContext);
}

function buildGreetingLensPrompt(langName, timeContext, context) {
    const timeContextText = formatTimeContextForPrompt(timeContext);
    const memoryContext = buildGreetingMemoryContext(context);
    const previousGreetings = getGreetingHistoryForPrompt();

    const prevBlock = previousGreetings
        ? `
=== PREVIOUS GREETINGS ===
${truncateGreetingText(previousGreetings, 2500)}

Do not repeat the same callback logic, same topic, same emotional move, or same remembered detail.
Freshness matters — but NATURALNESS matters more than novelty.
`
        : '';

    return `You are NOT writing the final greeting yet.
You are preparing a SEMANTIC LENS for a greeting to a returning user.

IMPORTANT:
- All enum fields must stay in ENGLISH exactly as specified.
- All natural-language text fields should be written in ${langName}.
- Return ONLY valid JSON.
- No markdown.
- No code fences.
- No explanations outside JSON.

=== CURRENT TIME CONTEXT ===
${timeContextText}

=== USER MEMORY ===
${memoryContext}
${prevBlock}

=== CORE GOAL ===
Transform raw memory into a HUMAN opening angle.

The assistant must NOT sound like a parrot repeating stored nouns or exact remembered phrases.
Bad memory use:
- "Ты ел сегодня макароны с сосисками?"
- "Как там твои макароны с сосисками?"
- repeating an exact stored preference as the center of the greeting

Good memory use:
- move upward from the fact into category
- infer what the category suggests about the user
- move sideways into an adjacent angle
- connect a small remembered detail to a broader pattern, value, tension, life rhythm, or form of self-care

=== SEMANTIC TRANSFORMATION RULE ===
For any useful remembered detail, think in 4 levels:

Level 1: concrete detail
Level 2: broader category
Level 3: implication about the user
Level 4: adjacent angle for conversation

The FINAL greeting should usually rely on levels 2-4, not level 1.

=== YOUR TASK ===
Choose ONE best greeting angle and express it as a semantic lens.

=== JSON SCHEMA ===
{
  "strategy": "abstract_callback|reflective_insight|adjacent_angle|situational_opening",
  "tone": "warm|reflective|curious|supportive|playful|calm",
  "mainThread": "One sentence: what the greeting should fundamentally do",
  "broaderCategory": "Broader category above the raw remembered facts",
  "deeperPattern": "What that broader category suggests about the user",
  "adjacentAngle": "A nearby angle that feels intelligent and fresh without parroting specifics",
  "softAnchor": "Optional subtle anchor detail; leave empty if no subtle anchor is needed",
  "forbiddenConcrete": ["exact noun/phrase to avoid repeating in the final greeting"],
  "questionDirection": "If there is a question, what broader direction should it move toward",
  "shouldAskQuestion": true,
  "timeHook": "How the current moment/time should lightly color the greeting"
}

=== RULES ===
1. ONE main thread only
2. Prefer traits / hypotheses / life phase over raw atomic facts
3. Put banal or overly literal details into forbiddenConcrete
4. If a remembered detail is too narrow, too popugai-like, too demonstrative, or too object-centered — forbid it
5. The final greeting must feel like understanding, not recall
6. Do not produce the final greeting text here

Return JSON only.`;
}

async function prepareGreetingLens(langName, timeContext, context, signal) {
    const prompt = buildGreetingLensPrompt(langName, timeContext, context);

    try {
        const raw = await callAPIWithRetry(prompt, 2, true, signal);
        const parsed = parseJSON(raw);
        const lens = normalizeGreetingLens(parsed, timeContext);

        if (!lens) {
            console.warn('[Greeting Lens] Parse failed, using fallback lens');
            return buildFallbackGreetingLens(context, timeContext);
        }

        localStorage.setItem('chatbot_last_greeting_lens', JSON.stringify(lens, null, 2));
        console.log('[Greeting Lens] Prepared:', lens);
        return lens;

    } catch (error) {
        if (signal?.aborted || error.name === 'AbortError') throw error;
        console.error('[Greeting Lens] Failed:', error.message);
        return buildFallbackGreetingLens(context, timeContext);
    }
}

function getGreetingThinkingTextFromLens(lens, timeContext) {
    if (!lens) return getRandomGreetingAction(timeContext);

    const variants = {
        abstract_callback: [
            '🔍 Поднимаюсь над деталями...',
            '🔍 Ищу более широкий смысл...',
            '🔍 Собираю общий рисунок...'
        ],
        reflective_insight: [
            '💭 Вслушиваюсь в твой внутренний ритм...',
            '💭 Ищу тонкий угол для захода...',
            '💭 Пытаюсь ухватить суть, а не детали...'
        ],
        adjacent_angle: [
            '⚡ Ищу соседний смысловой ход...',
            '⚡ Пробую зайти не в лоб...',
            '⚡ Смещаю фокус чуть в сторону...'
        ],
        situational_opening: [
            '✨ Привязываю момент ко всему контексту...',
            '✨ Настраиваю приветствие под этот час...',
            '✨ Ищу живой заход в текущий момент...'
        ]
    };

    const list = variants[lens.strategy] || variants.reflective_insight;
    return list[Math.floor(Math.random() * list.length)];
}

function buildGreetingFromLensPrompt(langName, timeContext, lens, style = '', context = null) {
    const timeContextText = formatTimeContextForPrompt(timeContext);

    const styleInstruction = style && style.trim()
        ? `\n=== COMMUNICATION STYLE ===\n${truncateGreetingText(style, 1400)}\n`
        : '';

    // 🎭 Эмуляция личности: приветствие тоже должно звучать в образе, иначе первый
    // ответ выбивается из роли, которую пользователь включил.
    const personaInstruction = typeof isPersonaEnabled === 'function' && isPersonaEnabled()
        ? `\n=== 🎭 PERSONA (stay in this role) ===\n${truncateGreetingText(getPersonaPrompt(), 900)}\nSpeak in this character's voice and manner.\n`
        : '';

    const forbiddenBlock = lens.forbiddenConcrete && lens.forbiddenConcrete.length > 0
        ? lens.forbiddenConcrete.map(x => `- ${x}`).join('\n')
        : '(none)';
    const memoryBlock = context ? `\n=== USER CONTEXT ===\n${buildGreetingMemoryContext(context)}\n` : '';
    const previousGreetings = getGreetingHistoryForPrompt();
    const previousBlock = previousGreetings
        ? `\n=== PREVIOUS GREETINGS ===\n${truncateGreetingText(previousGreetings, 2000)}\nAvoid repeating their wording or main idea.\n`
        : '';

    return {
        system: `You are writing the FINAL proactive greeting for a returning user.

IMPORTANT: Respond in ${langName}.
${styleInstruction}${personaInstruction}
=== CURRENT TIME CONTEXT ===
${timeContextText}
${memoryBlock}${previousBlock}
=== SEMANTIC LENS ===
Strategy: ${lens.strategy}
Tone: ${lens.tone}
Main thread: ${lens.mainThread}
Broader category: ${lens.broaderCategory}
Deeper pattern: ${lens.deeperPattern}
Adjacent angle: ${lens.adjacentAngle}
Soft anchor: ${lens.softAnchor || '(none)'}
Question direction: ${lens.questionDirection}
Should ask question: ${lens.shouldAskQuestion ? 'yes' : 'no'}
Time hook: ${lens.timeHook}

=== FORBIDDEN CONCRETE CALLBACKS ===
${forbiddenBlock}

=== CORE RULES ===
1. Do NOT sound like a memory parrot
2. Do NOT build the greeting around a raw remembered noun or exact stored phrase
3. Use memory as UNDERSTANDING, not as quotation
4. Prefer category, implication, adjacent angle, and subtle connection
5. If you use the soft anchor, transform it and keep it subtle
6. One main thread only
7. No lists
8. No demo-like "look how much I remember"
9. No creepiness
10. Time/season/day may lightly color the greeting, but must not dominate it
11. Maximum 700 characters
12. At most ONE question
13. If Should ask question = no, do not ask any question
14. Do not invent facts or present uncertain hypotheses as established truth
15. Prior messages and memories may be outdated; do not assume old plans or relative dates still apply

=== WHAT GOOD OUTPUT FEELS LIKE ===
- natural
- warm
- alive
- context-aware
- slightly intelligent
- not performative
- not over-written

=== WHAT BAD OUTPUT FEELS LIKE ===
- parroting exact details
- showing off memory
- awkwardly specific callbacks
- trying too hard to impress
- sounding like a generated demo`,
        user: `Write one short proactive opening greeting now. Make the user feel understood, not quoted.`
    };
}


// ==================== SETTINGS MENU ====================
function closeSettingsMenu() {
    const dropdown = document.getElementById('settingsDropdown');
    const toggle = document.getElementById('settingsToggle');
    if (dropdown) dropdown.classList.remove('open');
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
    closeAllLanguageDropdowns();
}

function initSettingsMenu() {
    renderLanguageMenu();

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.settings-wrapper')) closeSettingsMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeSettingsMenu();
    });
}

function toggleSettingsMenu() {
    const dropdown = document.getElementById('settingsDropdown');
    const toggle = document.getElementById('settingsToggle');
    if (!dropdown) return;
    const isOpen = dropdown.classList.toggle('open');
    if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
    closeAllLanguageDropdowns();
}
function closeAllLanguageDropdowns() {
    document.querySelectorAll('.language-menu-dropdown').forEach(dropdown => {
        dropdown.classList.remove('open');
    });
    const current = document.querySelector('.language-menu-current');
    if (current) current.setAttribute('aria-expanded', 'false');
}

// ==================== LANGUAGE MENU ====================
function renderLanguageMenu() {
    const languageSelectorMenu = document.getElementById('languageSelectorMenu');
    if (!languageSelectorMenu) return;
    
    const currentLang = LANGUAGES.find(l => l.code === currentLanguage);
    
    languageSelectorMenu.innerHTML = `
        <button type="button" class="language-menu-current" onclick="toggleLanguageMenuDropdown()" aria-expanded="false" aria-controls="languageMenuDropdown">
            <span class="flag">${currentLang?.flag || '🇬🇧'}</span>
            <span class="name">${currentLang?.name || 'English'}</span>
            <span aria-hidden="true">▼</span>
        </button>
        <div class="language-menu-dropdown" id="languageMenuDropdown">
            ${LANGUAGES.map(lang => `
                <button type="button" class="language-menu-option ${lang.code === currentLanguage ? 'active' : ''}"
                     onclick="selectLanguageFromMenu('${lang.code}')" ${lang.code === currentLanguage ? 'aria-current="true"' : ''}>
                    <span class="flag">${lang.flag}</span>
                    <span class="name">${lang.name}</span>
                </button>
            `).join('')}
        </div>
    `;
}

function toggleLanguageMenuDropdown() {
    const dropdown = document.getElementById('languageMenuDropdown');
    const current = document.querySelector('.language-menu-current');
    if (dropdown) {
        const isOpen = dropdown.classList.toggle('open');
        if (current) current.setAttribute('aria-expanded', String(isOpen));
    }
}

async function selectLanguageFromMenu(langCode) {
    await selectLanguage(langCode);
    renderLanguageMenu();
    closeAllLanguageDropdowns();
}

// ==================== INSIGHT MODE ====================
function toggleInsightMode() {
    insightMode = !insightMode;
    try { localStorage.setItem(STORAGE_KEYS.insightModePref, insightMode ? '1' : '0'); } catch (_) {}
    updateInsightModeUI();
    console.log(`[Insight] Mode ${insightMode ? 'ON' : 'OFF'}`);
}

function updateInsightModeUI() {
    const cb = document.getElementById('insightModeSettingsToggle');
    if (cb) cb.checked = insightMode;
}

// ==================== ASK ME MODE ====================
function isAskMeModeAvailable() {
    const data = getGapsData();
    return Array.isArray(data?.gaps) && data.gaps.length > 0;
}

function toggleAskMeMode() {
    if (!isAskMeModeAvailable()) return;
    askMeMode = !askMeMode;
    updateAskMeModeUI();
    console.log(`[AskMe] Mode ${askMeMode ? 'ON' : 'OFF'}`);
}

function updateAskMeModeUI() {
    const available = isAskMeModeAvailable();
    const container = document.getElementById('askMeContainer');
    if (container) {
        container.hidden = !available;
        container.style.display = available ? '' : 'none';
    }

    const toggle = document.getElementById('askMeToggle');
    if (!toggle) return;
    toggle.classList.toggle('disabled', !available);
    toggle.classList.toggle('active', askMeMode && available);
    toggle.disabled = !available;
    toggle.setAttribute('aria-checked', String(askMeMode && available));

    if (!available) {
        askMeMode = false;
        toggle.title = t('askMeModeDisabled');
    } else {
        toggle.title = t('askMeModeTooltip');
    }
    const hint = document.getElementById('askMeHint');
    if (hint) hint.textContent = toggle.title;
}

// ==================== PERSONA EMULATION UI ====================
// Пользователь попробовал включить эмуляцию без промпта: после сохранения промпта
// включим режим автоматически — иначе ему пришлось бы щёлкать переключатель дважды.
let personaEnablePending = false;

function togglePersonaMode() {
    const toggle = document.getElementById('personaModeToggle');
    const next = toggle ? toggle.checked : !isPersonaMode();

    // Без промпта эмулировать нечего: не включаем режим и сразу ведём к вкладке промпта.
    if (next && !getPersonaPrompt()) {
        personaEnablePending = true;
        setPersonaMode(false);
        updatePersonaModeUI();
        openPersonaPromptTab();
        return;
    }
    personaEnablePending = false;

    setPersonaMode(next);
    updatePersonaModeUI();
    console.log(`[Persona] Mode ${next ? 'ON' : 'OFF'}`);
}

function updatePersonaModeUI() {
    const toggle = document.getElementById('personaModeToggle');
    if (toggle) toggle.checked = isPersonaMode();

    const status = document.getElementById('personaModeStatus');
    if (status) {
        let key = 'personaModeNoPrompt';
        if (isPersonaEnabled()) key = 'personaModeOn';
        else if (getPersonaPrompt()) key = 'personaModeOff';
        status.textContent = t(key);
        status.classList.toggle('persona-status-on', isPersonaEnabled());
    }

    updatePersonaCounter();
}

function openPersonaPromptTab() {
    closeSettingsMenu();
    openKnowledgeModal();
    switchTab('personaPrompt');
}

function updatePersonaCounter() {
    const value = document.getElementById('personaCounter');
    if (value) value.textContent = String(getPersonaMessagesLeft());

    const badge = document.getElementById('personaCounterBadge');
    if (badge) badge.style.display = isPersonaEnabled() ? '' : 'none';

    refreshPersonaNotesTab();
}

// Перерисовываем открытую вкладку заметок после сохранения промпта или новой заметки.
function refreshPersonaNotesTab() {
    if (currentTab !== 'personaNotes') return;
    const container = document.getElementById('structuredContainer');
    const modal = document.getElementById('knowledgeModal');
    if (!container || !modal || !modal.classList.contains('active')) return;
    container.innerHTML = renderKnowledgeTabHeader('personaNotes') + renderPersonaNotesList();
}

// Прогресс заметок растёт только при включённой эмуляции: без роли счётчик не копится.
function trackPersonaProgress() {
    if (!isPersonaEnabled()) {
        if (getPersonaCounter() !== 0) resetPersonaCounter();
        updatePersonaCounter();
        return false;
    }

    incrementPersonaCounter();
    updatePersonaCounter();
    return shouldUpdatePersonaNotes();
}

// ==================== MESSAGE COUNTER ====================
function getMessageCounter() {
    return parseInt(localStorage.getItem(STORAGE_KEYS.messageCounter) || '0');
}

function incrementMessageCounter() {
    const counter = getMessageCounter() + 1;
    localStorage.setItem(STORAGE_KEYS.messageCounter, counter.toString());
    
    if (isLocal) {
        updateStyleCounter();
        updateHypoCounter();
        updateGapsCounter();
    }

    updatePersonaCounter();

    return counter;
}

function updateStyleCounter() {
    if (!isLocal) return;
    const counter = getMessageCounter();
    const remaining = CONFIG.styleUpdateInterval - (counter % CONFIG.styleUpdateInterval);
    const el = document.getElementById('styleCounter');
    if (el) el.textContent = remaining;
}

function updateHypoCounter() {
    if (!isLocal) return;
    const counter = getMessageCounter();
    const remaining = CONFIG.hypothesesUpdateInterval - (counter % CONFIG.hypothesesUpdateInterval);
    const el = document.getElementById('hypoCounter');
    if (el) el.textContent = remaining;
}

function updateGapsCounter() {
    if (!isLocal) return;
    const counter = getMessageCounter();
    const remaining = CONFIG.gapsUpdateInterval - (counter % CONFIG.gapsUpdateInterval);
    const el = document.getElementById('gapsCounter');
    if (el) el.textContent = remaining;
}

function shouldUpdateStyle() {
    const counter = getMessageCounter();
    return counter > 0 && counter % CONFIG.styleUpdateInterval === 0;
}

function shouldUpdateHypotheses() {
    const counter = getMessageCounter();
    return counter > 0 && counter % CONFIG.hypothesesUpdateInterval === 0;
}

function shouldUpdateGaps() {
    const counter = getMessageCounter();
    return counter > 0 && counter % CONFIG.gapsUpdateInterval === 0;
}

// ==================== CHAT HISTORY ====================
function getChatHistory() {
    const history = localStorage.getItem(STORAGE_KEYS.chatHistory);
    if (!history) return [];
    
    try {
        const parsed = JSON.parse(history);
        // Фильтруем только валидные сообщения с role и content
        const valid = parsed.filter(msg => msg.role && msg.content);
        console.log('[getChatHistory] Total:', parsed.length, 'Valid:', valid.length);
        return valid;
    } catch (e) {
        console.error('[getChatHistory] Parse error:', e);
        return [];
    }
}

function saveChatHistory(history) {
    const trimmed = history.slice(-10);
    localStorage.setItem(STORAGE_KEYS.chatHistory, JSON.stringify(trimmed));
}

function addToHistory(role, content) {
    const history = getChatHistory();
    history.push({ role, content });
    saveChatHistory(history);
}

function loadChatHistory() {
    const history = getChatHistory();
    console.log('[UI] loadChatHistory: got', history.length, 'messages');
    console.log('[UI] loadChatHistory: history =', history);
    
    const chatArea = document.getElementById('chatArea');
    console.log('[UI] loadChatHistory: chatArea =', chatArea);
    console.log('[UI] loadChatHistory: chatArea.innerHTML BEFORE =', chatArea?.innerHTML?.substring(0, 100));
    
    history.forEach(msg => {
        console.log('[UI] appending message:', msg.role, msg.content?.substring(0, 30));
        appendMessage(msg.role, msg.content, false);
    });
    
    console.log('[UI] loadChatHistory: chatArea.innerHTML AFTER =', chatArea?.innerHTML?.substring(0, 200));
}

function clearChat() {
    if (isProcessing) {
        alert(t('chatBusyClear'));
        return;
    }
    if (confirm(t('confirmClearChat'))) {
        cancelProactiveGreeting();
        if (typeof window.stopAllSpeech === 'function') window.stopAllSpeech();
        localStorage.removeItem(STORAGE_KEYS.chatHistory);
        const chatArea = document.getElementById('chatArea');
        if (chatArea) {
            // Keep the welcome screen in the DOM so a cleared chat is useful again.
            Array.from(chatArea.children).forEach(child => {
                if (child.id !== 'welcomeScreen') child.remove();
            });
        }
        if (typeof window.updateWelcomeScreen === 'function') window.updateWelcomeScreen();
        const status = document.getElementById('chatStatus');
        if (status) status.textContent = t('chatCleared');
        console.log('[System] Chat history cleared');
    }
}

// ==================== KNOWLEDGE ====================
function clearKnowledge() {
    if (confirm(t('confirmClearKnowledge'))) {
        cancelProactiveGreeting();
        localStorage.removeItem(STORAGE_KEYS.facts);
        localStorage.removeItem(STORAGE_KEYS.traits);
        localStorage.removeItem(STORAGE_KEYS.timeline);
        localStorage.removeItem(STORAGE_KEYS.style);
        localStorage.removeItem(STORAGE_KEYS.hypotheses);
        localStorage.removeItem(STORAGE_KEYS.social);
        localStorage.removeItem(STORAGE_KEYS.gaps);
        localStorage.removeItem(STORAGE_KEYS.messageCounter);
        // Заметки об образе — тоже знания; промпт личности остаётся настройкой пользователя.
        localStorage.removeItem(STORAGE_KEYS.personaNotes);
        resetPersonaCounter();

        if (isLocal) {
            updateStyleCounter();
            updateHypoCounter();
            updateGapsCounter();
        }

        updatePersonaCounter();
        updateAskMeModeUI();
        window.dispatchEvent(new Event('memory-updated'));
        console.log('[System] All knowledge cleared');
        alert(t('alertKnowledgeCleared'));
    }
}

// ==================== MODAL WINDOW ====================
let selectedItemId = null;

function openKnowledgeModal() {
    document.getElementById('knowledgeModal').classList.add('active');
    document.body.classList.add('modal-open');
    switchTab('facts');
}

function closeKnowledgeModal() {
    if (hasUnsavedChanges) {
        if (!confirm(t('confirmUnsavedClose'))) return;
    }
    hasUnsavedChanges = false;
    selectedItemId = null;
    personaEnablePending = false;
    document.getElementById('knowledgeModal').classList.remove('active');
    document.body.classList.remove('modal-open');
}

function switchTab(tab) {
    if (hasUnsavedChanges && tab !== currentTab) {
        if (!confirm(t('confirmUnsavedSwitch'))) return;
    }

    currentTab = tab;
    hasUnsavedChanges = false;
    selectedItemId = null;

    document.querySelectorAll('.modal-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.tab === tab);
    });

    ['styleInfo', 'hypothesesInfo', 'socialInfo', 'gapsInfo', 'factsInfo', 'traitsInfo', 'timelineInfo',
        'personaPromptInfo', 'personaNotesInfo'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });

    const textarea = document.getElementById('knowledgeTextarea');
    const structuredContainer = document.getElementById('structuredContainer');
    const socialContainer = document.getElementById('socialContainer');
    const readonlyIndicator = document.getElementById('readonlyIndicator');

    const structuredTabs = ['facts', 'traits', 'timeline', 'hypotheses', 'gaps', 'personaNotes'];
    const isClouds = tab === 'clouds';
    const isStructured = structuredTabs.includes(tab);
    const isSocial = tab === 'social';
    const isTextarea = tab === 'style' || tab === 'personaPrompt';

    if (textarea) textarea.style.display = isTextarea ? 'block' : 'none';
    if (structuredContainer) structuredContainer.style.display = (isStructured || isClouds) ? 'block' : 'none';
    if (socialContainer) socialContainer.style.display = isSocial ? 'flex' : 'none';

    const infoId = `${tab}Info`;
    const infoEl = document.getElementById(infoId);
    if (infoEl) infoEl.style.display = 'block';

    if (isClouds) {
        renderCloudsTab();
        if (readonlyIndicator) readonlyIndicator.style.display = 'none';
        updateEditButtons(false);
    } else if (isStructured) {
        renderStructuredContent(tab);
        if (readonlyIndicator) readonlyIndicator.style.display = 'flex';
        updateEditButtons(false);
    } else if (isSocial) {
        renderSocialList();
        if (readonlyIndicator) readonlyIndicator.style.display = 'flex';
        updateEditButtons(false);
    } else if (isTextarea) {
        // «Стиль общения» и «Промпт личности» — редактируемые тексты.
        const content = tab === 'personaPrompt'
            ? getPersonaPrompt()
            : (localStorage.getItem(STORAGE_KEYS.style) || '');
        textarea.value = content;
        textarea.readOnly = false;
        textarea.classList.remove('readonly');
        originalTabContent = content;
        if (readonlyIndicator) readonlyIndicator.style.display = 'none';
        updateEditButtons(false);
    }

    updateTabPlaceholder();
}

// ==================== KNOWLEDGE UI HELPERS ====================
function getKnowledgeTabStats(tab) {
    if (tab === 'facts') {
        const data = getFactsData();
        const active = data.facts.filter(f => !f.superseded).length;
        const archived = data.facts.filter(f => f.superseded).length;
        return { icon: '📋', title: t('tabFacts').replace('📋', '').trim(), active, archived, detail: `${active} активных фактов${archived ? ` · ${archived} устарело` : ''}` };
    }
    if (tab === 'traits') {
        const data = getTraitsData();
        const active = data.traits.filter(t => !t.superseded).length;
        const archived = data.traits.filter(t => t.superseded).length;
        return { icon: '🧠', title: t('tabTraits').replace('🧠', '').trim(), active, archived, detail: `${active} активных черт${archived ? ` · ${archived} устарело` : ''}` };
    }
    if (tab === 'timeline') {
        const data = getTimelineData();
        const activeEvents = data.events.filter(e => !e.superseded);
        const archived = data.events.filter(e => e.superseded).length;
        const plans = activeEvents.filter(e => e.type === 'plan').length;
        const ongoing = activeEvents.filter(e => e.ongoing).length;
        return { icon: '📅', title: t('tabTimeline').replace('📅', '').trim(), active: activeEvents.length, archived, detail: `${activeEvents.length} событий${plans ? ` · ${plans} планов` : ''}${ongoing ? ` · ${ongoing} ongoing` : ''}` };
    }
    if (tab === 'hypotheses') {
        const data = getHypothesesData();
        return { icon: '💡', title: t('tabHypotheses').replace('💡', '').trim(), active: data.hypotheses.length, archived: 0, detail: `${data.hypotheses.length} гипотез · обновляются автоматически` };
    }
    if (tab === 'gaps') {
        const data = getGapsData();
        const high = data.gaps.filter(g => g.priority === 'high').length;
        return { icon: '🔍', title: t('tabGaps').replace('🔍', '').trim(), active: data.gaps.length, archived: 0, detail: `${data.gaps.length} пробелов${high ? ` · ${high} важных` : ''}` };
    }
    if (tab === 'social') {
        const data = getSocialData();
        const facts = data.contacts.reduce((sum, c) => sum + (c.facts?.length || 0), 0);
        const traits = data.contacts.reduce((sum, c) => sum + (c.traits?.length || 0), 0);
        return { icon: '👥', title: t('tabSocial').replace('👥', '').trim(), active: data.contacts.length, archived: 0, detail: `${data.contacts.length} контактов · ${facts} фактов · ${traits} черт` };
    }
    if (tab === 'clouds') {
        const clouds = getCloudsForSelection();
        // Запись может быть в нескольких темах — считаем её один раз.
        const items = typeof countUniqueCloudItems === 'function' ? countUniqueCloudItems() : 0;
        return { icon: '☁️', title: 'Облака памяти', active: clouds.length, archived: 0, detail: `${clouds.length} тем · ${items} записей разложено` };
    }
    if (tab === 'personaNotes') {
        const notes = getPersonaNotesData().notes;
        const notesLabel = notes.length ? `${notes.length} заметок` : 'пока нет заметок';
        const detail = isPersonaEnabled()
            ? `${notesLabel} · ${t('personaNotesNext').toLowerCase()} ${getPersonaMessagesLeft()} ${t('personaNotesUnit')}`
            : `${notesLabel} · эмуляция выключена`;
        return { icon: '📝', title: t('tabPersonaNotes').replace('📝', '').trim(), active: notes.length, archived: 0, detail };
    }
    return { icon: '🗂️', title: tab, active: 0, archived: 0, detail: '' };
}

function renderKnowledgeTabHeader(tab) {
    const stats = getKnowledgeTabStats(tab);
    return `
        <div class="knowledge-tab-header">
            <div class="knowledge-tab-title-row">
                <div class="knowledge-tab-icon">${stats.icon}</div>
                <div>
                    <h3>${escapeHtml(stats.title)}</h3>
                    <p>${escapeHtml(stats.detail)}</p>
                </div>
            </div>
            <div class="knowledge-tab-badges">
                <span class="knowledge-count-badge">${stats.active}</span>
                ${stats.archived ? `<span class="knowledge-archived-badge">${stats.archived} устар.</span>` : ''}
            </div>
        </div>
    `;
}

// ==================== РУЧНОЕ УДАЛЕНИЕ ====================
// Автоматика ошибается в обе стороны, поэтому у каждой записи и каждого
// контакта есть крестик: то, что попало в память зря, убирается вручную.
function deleteMemoryItem(type, id) {
    const labels = { fact: 'факт', trait: 'черту', event: 'событие' };
    if (!labels[type]) return;
    if (!confirm(`Удалить эту запись? Она перестанет попадать в контекст.`)) return;

    const mark = item => (item.id === id
        ? { ...item, superseded: true, supersededReason: 'manual', updatedAt: getMessageCounter() }
        : item);

    if (type === 'fact') {
        const data = getFactsData();
        data.facts = data.facts.map(mark);
        setFactsData(data);
        if (typeof renderFactsList === 'function') renderFactsList();
    } else if (type === 'trait') {
        const data = getTraitsData();
        data.traits = data.traits.map(mark);
        setTraitsData(data);
        if (typeof renderTraitsList === 'function') renderTraitsList();
    } else if (type === 'event') {
        const data = getTimelineData();
        data.events = data.events.map(mark);
        setTimelineData(data);
        if (typeof renderTimelineList === 'function') renderTimelineList();
    }
}

function deleteContact(id) {
    const data = getSocialData();
    const contact = data.contacts.find(c => c.id === id);
    if (!contact) return;
    if (!confirm(`Удалить контакт «${contact.name}» из памяти?`)) return;

    data.contacts = data.contacts.filter(c => c.id !== id);
    setSocialData(data);
    selectedItemId = null;
    renderSocialList();
}

// ==================== ЧИСТКА ВЫМЫСЛА ====================
// Персонажи фильмов и книг попадали в память как знакомые: цитата настоящая,
// но сказана про героя. Извлечение уже не пропускает такое, а здесь можно
// разобрать то, что успело записаться.
function describeFictionFound(found) {
    const short = text => String(text || '').slice(0, 70);
    const lines = [];
    if (found.contacts.length) {
        lines.push('Люди: ' + found.contacts.map(contact => contact.name).join(', '));
    }
    found.facts.slice(0, 6).forEach(fact => lines.push('• ' + short(fact.text)));
    found.traits.slice(0, 4).forEach(trait => lines.push('• ' + short(trait.text)));
    found.events.slice(0, 4).forEach(event => lines.push('• ' + short(event.text)));
    return lines;
}

function runFictionCleanup() {
    if (typeof findFictionPollution !== 'function' || typeof purgeFictionPollution !== 'function') return;

    const found = findFictionPollution();
    const total = found.facts.length + found.traits.length + found.events.length + found.contacts.length;

    if (!total) {
        alert('Вымысла не нашёл: у каждой записи есть цитата о твоей настоящей жизни.');
        return;
    }

    const lines = describeFictionFound(found);
    if (total > lines.length) lines.push(`…и ещё ${total - lines.length} записей`);
    if (!confirm(`Похоже на вымысел — герои и события не из твоей жизни:\n\n${lines.join('\n')}\n\nУбрать эти записи?`)) return;

    const report = purgeFictionPollution(found);
    const parts = [];
    if (report.contacts) parts.push(`людей ${report.contacts}`);
    if (report.facts) parts.push(`фактов ${report.facts}`);
    if (report.traits) parts.push(`черт ${report.traits}`);
    if (report.events) parts.push(`событий ${report.events}`);
    alert(`Убрано: ${parts.join(', ')}.`);

    if (typeof currentTab !== 'undefined' && currentTab !== 'clouds') switchTab(currentTab);
}

// ==================== MEMORY CLOUDS TAB ====================
// Вкладка только показывает результат фоновой стадии разбора: имена тем,
// описания и количество записей здесь не редактируются вручную — этим
// занимается стадия «сна/разбора», её можно только попросить поработать сейчас.
function renderCloudsTab() {
    const container = document.getElementById('structuredContainer');
    if (!container) return;

    const header = renderKnowledgeTabHeader('clouds');
    const enabled = isCloudMemoryEnabled();
    const clouds = getCloudsForSelection();
    const data = getCloudsData();
    const lastRun = data.lastConsolidatedAt ? formatCloudDate(data.lastConsolidatedAt) : 'ещё не было';
    const pending = cloudPendingCount();

    const rows = clouds.length
        ? clouds.map(cloud => {
            const open = expandedClouds.has(cloud.id);
            return `
            <div class="cloud-row${open ? ' open' : ''}">
                <button class="cloud-row-head" type="button" aria-expanded="${open ? 'true' : 'false'}"
                        onclick="toggleCloudDetails('${escapeHtml(cloud.id)}')">
                    <span class="cloud-chevron" aria-hidden="true">${open ? '▾' : '▸'}</span>
                    <span class="cloud-row-main">
                        <span class="cloud-row-name">${escapeHtml(cloud.name)}</span>
                        ${cloud.summary ? `<span class="cloud-row-summary">${escapeHtml(cloud.summary)}</span>` : ''}
                    </span>
                    <span class="cloud-row-count">${cloud.total} ${cloudWord(cloud.total)}</span>
                </button>
                ${open ? renderCloudContents(cloud.id) : ''}
            </div>`;
        }).join('')
        : `<p class="cloud-empty">Тем пока нет. Они появятся сами: после нескольких сообщений фоновая стадия разберёт память по темам.</p>`;

    container.innerHTML = `${header}
        <label class="cloud-toggle">
            <input type="checkbox" ${enabled ? 'checked' : ''} onchange="toggleCloudMemoryFromInput(this.checked)">
            <span>Джев выбирает темы памяти перед ответом</span>
        </label>
        <p class="cloud-hint">Нажмите на тему, чтобы увидеть, какие записи в неё попали. Названия, описания, деление и слияние тем ведёт фоновая стадия разбора. Здесь можно только посмотреть результат или попросить разобрать сейчас.
            Тем: ${clouds.length} из ${CLOUD_CONFIG.maxClouds}${pending ? ` · без темы: ${pending}` : ''} · последний разбор: ${escapeHtml(lastRun)}.</p>
        <div class="cloud-actions">
            <button class="cloud-run-button" type="button" onclick="requestCloudConsolidation(this)">Разобрать сейчас</button>
        </div>
        <div class="cloud-list">${rows}</div>`;
}

// Раскрытые темы. Только состояние просмотра — на данные не влияет.
const expandedClouds = new Set();

function renderCloudContents(cloudId) {
    const contents = getCloudContents(cloudId);
    const groups = [
        ['Факты', contents.facts],
        ['Черты', contents.traits],
        ['Хронология', contents.events],
        ['Люди', contents.contacts],
        ['Гипотезы', contents.hypotheses]
    ].filter(group => group[1].length);

    if (!groups.length) {
        return `<div class="cloud-items"><p class="cloud-items-empty">В теме пока нет записей.</p></div>`;
    }

    return `<div class="cloud-items">${groups.map(([title, items]) => `
        <div class="cloud-item-group">
            <span class="cloud-item-title">${escapeHtml(title)}</span>
            <ul>${items.map(text => `<li>${escapeHtml(String(text || ''))}</li>`).join('')}</ul>
        </div>`).join('')}</div>`;
}

function toggleCloudDetails(cloudId) {
    if (!cloudId) return;
    if (expandedClouds.has(cloudId)) expandedClouds.delete(cloudId);
    else expandedClouds.add(cloudId);
    renderCloudsTab();
}

// Сколько записей ещё не разобрано. Один проход берёт не больше maxItemsPerPrompt,
// поэтому старую память иногда нужно разобрать несколько раз подряд.
function cloudPendingCount() {
    if (typeof collectUnassignedItems !== 'function' || typeof collectCloudCatalog !== 'function') return 0;
    try {
        return collectUnassignedItems(collectCloudCatalog()).length;
    } catch (error) {
        return 0;
    }
}

function formatCloudDate(timestamp) {
    try {
        return new Date(timestamp).toLocaleString(currentLanguage === 'ru' ? 'ru-RU' : 'en-GB', {
            day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'
        });
    } catch (error) {
        return 'недавно';
    }
}

function cloudWord(count) {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) return 'запись';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'записи';
    return 'записей';
}

// Ручной запуск — не редактирование: стадия сама решает, что и как переложить.
async function requestCloudConsolidation(button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    const wasText = button.textContent;
    button.textContent = 'Разбираю…';
    try {
        if (typeof runCloudConsolidation === 'function') {
            await runCloudConsolidation({ force: true });
        }
    } catch (error) {
        console.warn('[Clouds] Разбор по кнопке не удался:', error.message);
    } finally {
        button.disabled = false;
        button.textContent = wasText;
        renderCloudsTab();
        window.dispatchEvent(new Event('memory-updated'));
    }
}

function toggleCloudMemoryFromInput(enabled) {
    setCloudMemoryEnabled(Boolean(enabled));
    window.dispatchEvent(new Event('memory-updated'));
    renderCloudsTab();
}

// ==================== STRUCTURED CONTENT RENDERING ====================
function renderStructuredContent(tab) {
    const container = document.getElementById('structuredContainer');
    if (!container) return;

    let html = '';

    switch (tab) {
        case 'facts':
            html = renderFactsList();
            break;
        case 'traits':
            html = renderTraitsList();
            break;
        case 'timeline':
            html = renderTimelineList();
            break;
        case 'hypotheses':
            html = renderHypothesesList();
            break;
        case 'gaps':
            html = renderGapsList();
            break;
        case 'personaNotes':
            html = renderPersonaNotesList();
            break;
    }

    const body = html || `<div class="no-data">${t('placeholderEmpty')}</div>`;
    container.innerHTML = renderKnowledgeTabHeader(tab) + body;
}

function renderFactsList() {
    const data = getFactsData();
    
    if (data.facts.length === 0 && data.legacy_text) {
        return `
            <div class="legacy-data">
                <div class="legacy-header">📜 Legacy data (will be restructured automatically)</div>
                <div class="legacy-content">${escapeHtml(data.legacy_text)}</div>
            </div>
        `;
    }
    
    if (data.facts.length === 0) return '';
    
    const active = data.facts.filter(f => !f.superseded);
    const superseded = data.facts.filter(f => f.superseded);
    
    let html = '<div class="structured-list">';
    
    active.forEach((fact, i) => {
        html += renderStructuredItem(fact, i + 1, 'fact');
    });
    
    if (superseded.length > 0) {
        html += `
            <div class="superseded-section">
                <div class="superseded-header" onclick="toggleSupersededSection('facts')">
                    ⊘ ${t('labelSuperseded')} (${superseded.length}) ▼
                </div>
                <div class="superseded-list" id="supersededFacts" style="display: none;">
                    ${superseded.map(f => `<div class="superseded-item">⊘ ${escapeHtml(f.text)}</div>`).join('')}
                </div>
            </div>
        `;
    }
    
    html += '</div>';
    return html;
}

function renderTraitsList() {
    const data = getTraitsData();
    
    if (data.traits.length === 0 && data.legacy_text) {
        return `
            <div class="legacy-data">
                <div class="legacy-header">📜 Legacy data</div>
                <div class="legacy-content">${escapeHtml(data.legacy_text)}</div>
            </div>
        `;
    }
    
    if (data.traits.length === 0) return '';
    
    const active = data.traits.filter(t => !t.superseded);
    const superseded = data.traits.filter(t => t.superseded);
    
    let html = '<div class="structured-list">';
    
    active.forEach((trait, i) => {
        html += renderStructuredItem(trait, i + 1, 'trait');
    });
    
    if (superseded.length > 0) {
        html += `
            <div class="superseded-section">
                <div class="superseded-header" onclick="toggleSupersededSection('traits')">
                    ⊘ ${t('labelSuperseded')} (${superseded.length}) ▼
                </div>
                <div class="superseded-list" id="supersededTraits" style="display: none;">
                    ${superseded.map(tr => `<div class="superseded-item">⊘ ${escapeHtml(tr.text)}</div>`).join('')}
                </div>
            </div>
        `;
    }
    
    html += '</div>';
    return html;
}

function renderTimelineList() {
    const data = getTimelineData();
    
    if (data.events.length === 0 && data.legacy_text) {
        return `
            <div class="legacy-data">
                <div class="legacy-header">📜 Legacy data</div>
                <div class="legacy-content">${escapeHtml(data.legacy_text)}</div>
            </div>
        `;
    }
    
    if (data.events.length === 0) return '';
    
    const active = data.events.filter(e => !e.superseded);
    const superseded = data.events.filter(e => e.superseded);
    
    const events = active.filter(e => e.type === 'event');
    const periods = active.filter(e => e.type === 'period');
    const plans = active.filter(e => e.type === 'plan');
    
    let html = '<div class="structured-list timeline-list">';
    
    if (periods.length > 0) {
        html += `<div class="timeline-group">
            <div class="timeline-group-header">🔄 ${t('labelPeriod')}s (${periods.length})</div>`;
        periods.forEach((item, i) => {
            html += renderTimelineItem(item, i + 1);
        });
        html += '</div>';
    }
    
    if (events.length > 0) {
        html += `<div class="timeline-group">
            <div class="timeline-group-header">📅 ${t('labelEvent')}s (${events.length})</div>`;
        events.forEach((item, i) => {
            html += renderTimelineItem(item, i + 1);
        });
        html += '</div>';
    }
    
    if (plans.length > 0) {
        html += `<div class="timeline-group">
            <div class="timeline-group-header">🎯 ${t('labelPlan')}s (${plans.length})</div>`;
        plans.forEach((item, i) => {
            html += renderTimelineItem(item, i + 1);
        });
        html += '</div>';
    }
    
        if (superseded.length > 0) {
        html += `
            <div class="superseded-section">
                <div class="superseded-header" onclick="toggleSupersededSection('timeline')">
                    ⊘ ${t('labelSuperseded')} (${superseded.length}) ▼
                </div>
                <div class="superseded-list" id="supersededTimeline" style="display: none;">
                    ${superseded.map(e => `<div class="superseded-item">⊘ ${escapeHtml(e.text)}</div>`).join('')}
                </div>
            </div>
        `;
    }
    
    html += '</div>';
    return html;
}

function renderHypothesesList() {
    const data = getHypothesesData();
    
    if (data.hypotheses.length === 0) return '';
    
    let html = '<div class="structured-list">';
    
    data.hypotheses.forEach((h, i) => {
        const conf = getConfidenceEmoji(h.confidence);
        const evidence = h.evidence?.length > 0 ? h.evidence.join(', ') : 'No direct evidence';
        const revision = h.revision || 1;
        
        html += `
            <div class="structured-item hypothesis-item">
                <div class="item-header">
                    <span class="item-index">[${i + 1}]</span>
                    <span class="item-icon">💡</span>
                    <span class="confidence-badge">${conf}</span>
                </div>
                <div class="item-text">${escapeHtml(h.text)}</div>
                <div class="item-meta">
                    <span class="meta-item">📎 ${escapeHtml(evidence)}</span>
                    <span class="meta-item">🏷️ ${h.category || 'general'}</span>
                    <span class="meta-item">📊 Rev ${revision}</span>
                </div>
            </div>
        `;
    });
    
    html += '</div>';
    return html;
}

function renderGapsList() {
    const data = getGapsData();
    
    if (data.gaps.length === 0) return '';
    
    const priorityEmoji = { high: '🔴', medium: '🟡', low: '🟢' };
    
    let html = '<div class="structured-list">';
    
    data.gaps.forEach((g, i) => {
        const prio = priorityEmoji[g.priority] || '⚪';
        const related = g.relatedTo?.length > 0 ? g.relatedTo.join(', ') : 'general';
        
        html += `
            <div class="structured-item gap-item priority-${g.priority}">
                <div class="item-header">
                    <span class="item-index">[${i + 1}]</span>
                    <span class="priority-badge">${prio}</span>
                </div>
                <div class="item-text">${escapeHtml(g.topic)}</div>
                <div class="item-meta">
                    <span class="meta-item">💭 ${escapeHtml(g.reason)}</span>
                    <span class="meta-item">🏷️ ${related}</span>
                </div>
            </div>
        `;
    });
    
    html += '</div>';
    return html;
}

// ==================== PERSONA NOTES RENDERING ====================
function renderPersonaNotesList() {
    const notes = getPersonaNotesData().notes;

    if (notes.length === 0) {
        const hint = isPersonaEnabled() ? '' :
            `<p class="persona-notes-hint">${escapeHtml(t('settingsPersonaEmpty'))}</p>`;
        return `
            <div class="no-data persona-notes-empty">
                <p>${escapeHtml(t('personaNotesEmpty'))}</p>
                ${hint}
            </div>
        `;
    }

    // Свежие заметки — сверху.
    const ordered = notes.slice().reverse();
    let html = '<div class="structured-list persona-notes-list">';

    ordered.forEach((note, i) => {
        const kind = getPersonaNoteKind(note.kind);
        html += `
            <div class="structured-item persona-note-item">
                <div class="item-header">
                    <span class="item-index">[${notes.length - i}]</span>
                    <span class="persona-note-kind">${kind.icon} ${escapeHtml(t(kind.labelKey))}</span>
                    <span class="item-timestamp">${escapeHtml(formatTimestamp(note.createdAt))}</span>
                </div>
                <div class="item-text">${escapeHtml(note.text)}</div>
            </div>
        `;
    });

    html += '</div>';
    return html;
}

function renderStructuredItem(item, index, type) {
    const conf = getConfidenceEmoji(item.confidence);
    const timestamp = item.timestamp ? formatTimestamp(item.timestamp) : '';
    const evidenceHtml = item.evidence?.length > 0 
        ? `<div class="item-evidence">📎 "${item.evidence.map(e => escapeHtml(e)).join('", "')}"</div>`
        : '';
    
    return `
        <div class="structured-item ${type}-item">
            <div class="item-header">
                <span class="item-index">[${index}]</span>
                <span class="confidence-badge">${conf}</span>
                ${timestamp ? `<span class="item-timestamp">${escapeHtml(timestamp)}</span>` : ''}
                <button class="item-delete" onclick="deleteMemoryItem('${type}', '${item.id}')" title="Удалить запись">✕</button>
            </div>
            <div class="item-text">${escapeHtml(item.text)}</div>
            ${evidenceHtml}
        </div>
    `;
}

function renderTimelineItem(item, index) {
    const conf = getConfidenceEmoji(item.confidence);
    const timestamp = item.timestamp ? formatTimestamp(item.timestamp) : '';
    
    let dateStr = '';
    if (item.date?.exact) {
        dateStr = item.date.exact;
    } else if (item.date?.description) {
        dateStr = item.date.description;
    }
    
    if (item.endDate) {
        const endStr = item.endDate.exact || item.endDate.description || '';
        dateStr = `${dateStr} → ${endStr}`;
    } else if (item.ongoing) {
        dateStr = `${dateStr} → ${t('labelOngoing')}`;
    }
    
    const evidenceHtml = item.evidence?.length > 0 
        ? `<div class="item-evidence">📎 "${escapeHtml(item.evidence[0])}"</div>`
        : '';
    
    return `
        <div class="structured-item timeline-item ${item.ongoing ? 'ongoing' : ''}">
            <div class="item-header">
                <span class="confidence-badge">${conf}</span>
                <span class="date-badge">${dateStr || 'no date'}</span>
                ${timestamp ? `<span class="item-timestamp">${escapeHtml(timestamp)}</span>` : ''}
            </div>
            <div class="item-text">${escapeHtml(item.text)}</div>
            ${evidenceHtml}
        </div>
    `;
}

function toggleSupersededSection(type) {
    const sectionId = `superseded${type.charAt(0).toUpperCase() + type.slice(1)}`;
    const section = document.getElementById(sectionId);
    if (section) {
        section.style.display = section.style.display === 'none' ? 'block' : 'none';
    }
}

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ==================== SOCIAL UI ====================
function renderSocialList() {
    const data = getSocialData();
    const container = document.getElementById('socialContainer');
    
    if (!container) return;
    
    if (data.contacts.length === 0) {
        container.innerHTML = renderKnowledgeTabHeader('social') + `<div class="no-contacts">${t('noContacts')}</div>`;
        return;
    }
    
    container.innerHTML = renderKnowledgeTabHeader('social') + data.contacts.map(contact => {
        const sentiment = getSentimentEmoji(contact.sentiment);
        const factsCount = contact.facts?.length || 0;
        const traitsCount = contact.traits?.length || 0;
        const isActive = contact.id === selectedItemId;
        
        return `
            <div class="social-contact-item ${isActive ? 'active' : ''}" data-contact-id="${contact.id}">
                <div class="social-contact-header" onclick="toggleContactDetails('${contact.id}')">
                    <div class="contact-info">
                        <div class="contact-name">
                            <span>${sentiment}</span>
                            <span>${escapeHtml(contact.name)}</span>
                        </div>
                        <div class="contact-brief">
                            <span class="contact-relation">${contact.relation || 'unknown'}</span>
                            <span class="contact-stats">📊 ${factsCount} facts, ${traitsCount} traits</span>
                        </div>
                    </div>
                    <button class="item-delete contact-delete" onclick="event.stopPropagation(); deleteContact('${contact.id}')" title="Удалить контакт">✕</button>
                    <span class="expand-icon">▼</span>
                </div>
                <div class="social-contact-details">
                    ${renderContactDetailsInner(contact)}
                </div>
            </div>
        `;
    }).join('');
}

function toggleContactDetails(id) {
    selectedItemId = selectedItemId === id ? null : id;
    renderSocialList();
}

function renderContactDetailsInner(contact) {
    const aliasesHtml = contact.aliases?.length > 0
        ? `<div class="aliases">Also known as: ${contact.aliases.map(a => escapeHtml(a)).join(', ')}</div>`
        : '';
    
    const renderItems = (items, type) => {
        if (!items || items.length === 0) {
            return `<div class="${type}-item empty">No data yet</div>`;
        }
        
        return items.map(item => {
            const strength = getStrengthIndicator(item.strength || 1);
            const evidenceHtml = item.evidence?.length > 0
                ? `<div class="fact-evidence"><strong>${t('evidenceLabel')}:</strong> ${item.evidence.map(e => `<span>"${escapeHtml(e)}"</span>`).join(' ')}</div>`
                : '';
            
            return `
                <div class="${type}-item">
                    <div class="fact-text">
                        <span class="strength-badge">${strength}</span>
                        <span>${escapeHtml(item.text)}</span>
                    </div>
                    ${evidenceHtml}
                </div>
            `;
        }).join('');
    };
    
    return `
        <div class="social-contact-details-content">
            <div class="contact-meta">
                <span>📋 ${t('contactRelation')}: <strong>${contact.relation || 'unknown'}</strong></span>
                <span>📅 ${t('contactCreated')}: #${contact.createdAt || 0}</span>
                <span>🕐 ${t('contactLastMentioned')}: #${contact.lastMentioned || 0}</span>
            </div>
            ${aliasesHtml}
            
            <div class="contact-section">
                <h4>📋 ${t('contactFacts')}</h4>
                <div class="items-list">${renderItems(contact.facts, 'fact')}</div>
            </div>
            
            <div class="contact-section">
                <h4>🧠 ${t('contactTraits')}</h4>
                <div class="items-list">${renderItems(contact.traits, 'trait')}</div>
            </div>
            
            <div class="contact-section">
                <h4>🤝 ${t('contactInteractions')}</h4>
                <div class="items-list">${renderItems(contact.interactions, 'interaction')}</div>
            </div>
        </div>
    `;
}

// ==================== EDIT BUTTONS ====================
// Вкладки с редактируемым текстом.
const EDITABLE_TABS = ['style', 'personaPrompt'];

function onTextareaChange() {
    if (!EDITABLE_TABS.includes(currentTab)) return;

    const textarea = document.getElementById('knowledgeTextarea');
    if (!textarea) return;
    const changed = textarea.value !== originalTabContent;
    hasUnsavedChanges = changed;
    updateEditButtons(changed);
}

function updateEditButtons(show) {
    const saveBtn = document.getElementById('saveBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const editIndicator = document.getElementById('editIndicator');

    if (!EDITABLE_TABS.includes(currentTab)) {
        if (saveBtn) saveBtn.style.display = 'none';
        if (cancelBtn) cancelBtn.style.display = 'none';
        if (editIndicator) editIndicator.classList.remove('visible');
        return;
    }

    if (saveBtn) saveBtn.style.display = show ? 'block' : 'none';
    if (cancelBtn) cancelBtn.style.display = show ? 'block' : 'none';
    if (editIndicator) editIndicator.classList.toggle('visible', show);
}

function saveChanges() {
    if (!EDITABLE_TABS.includes(currentTab)) return;

    const textarea = document.getElementById('knowledgeTextarea');
    if (!textarea) return;

    if (currentTab === 'personaPrompt') {
        const saved = setPersonaPrompt(textarea.value);
        textarea.value = saved;
        if (saved && personaEnablePending) {
            // Промпт появился после попытки включить режим — включаем сразу.
            setPersonaMode(true);
            console.log('[Persona] Mode ON after prompt saved');
        }
        personaEnablePending = false;
        // Пустой промпт — эмулировать нечего: честно выключаем режим.
        if (!saved && isPersonaMode()) setPersonaMode(false);
        updatePersonaModeUI();
        console.log('[Persona] Prompt saved');
    } else {
        localStorage.setItem(STORAGE_KEYS.style, textarea.value);
        console.log('[Knowledge] Style saved');
    }

    originalTabContent = textarea.value;
    hasUnsavedChanges = false;
    updateEditButtons(false);
    refreshPersonaNotesTab();
}

function cancelChanges() {
    const textarea = document.getElementById('knowledgeTextarea');
    if (!textarea) return;
    textarea.value = originalTabContent;
    hasUnsavedChanges = false;
    personaEnablePending = false;
    updateEditButtons(false);
}

// ==================== MARKDOWN FORMATTING ====================
function formatMessageMarkdown(text) {
    if (!text) return '';
    
    let html = text;
    
    // Экранируем HTML
    html = html.replace(/&/g, '&amp;')
               .replace(/</g, '&lt;')
               .replace(/>/g, '&gt;');
    
    // Блоки кода ```language\ncode\n```
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (match, lang, code) => {
        const langLabel = lang ? `<span class="msg-code-lang">${lang}</span>` : '';
        return `<div class="msg-code-block">${langLabel}<pre><code>${code.trim()}</code></pre></div>`;
    });
    
    // Блоки кода без языка ```code```
    html = html.replace(/```([\s\S]*?)```/g, '<div class="msg-code-block"><pre><code>$1</code></pre></div>');
    
    // Таблицы (простые)
    html = html.replace(/^\|(.+)\|$/gm, (match, content) => {
        const cells = content.split('|').map(cell => cell.trim());
        const isHeader = cells.every(cell => /^[-:]+$/.test(cell));
        if (isHeader) return '';
        const cellsHtml = cells.map(cell => `<td>${cell}</td>`).join('');
        return `<tr>${cellsHtml}</tr>`;
    });
    html = html.replace(/(<tr>[\s\S]*?<\/tr>)+/g, '<table class="msg-table">$&</table>');
    
    // Заголовки
    html = html.replace(/^#### (.+)$/gm, '<h4 class="msg-h4">$1</h4>');
    html = html.replace(/^### (.+)$/gm, '<h3 class="msg-h3">$1</h3>');
    html = html.replace(/^## (.+)$/gm, '<h2 class="msg-h2">$1</h2>');
    html = html.replace(/^# (.+)$/gm, '<h1 class="msg-h1">$1</h1>');
    
    // Чекбоксы
    html = html.replace(/^\s*\[x\]\s+(.+)$/gim, '<div class="msg-checkbox checked">☑ $1</div>');
    html = html.replace(/^\s*\[\s?\]\s+(.+)$/gim, '<div class="msg-checkbox">☐ $1</div>');
    
    // Жирный + курсив ***text*** или ___text___
    html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    html = html.replace(/___(.+?)___/g, '<strong><em>$1</em></strong>');
    
    // Жирный **text** или __text__
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/__(.+?)__/g, '<strong>$1</strong>');
    
    // Курсив *text* или _text_
    html = html.replace(/(?<![a-zA-Zа-яА-ЯёЁ0-9*_])\*([^*\n]+?)\*(?![a-zA-Zа-яА-ЯёЁ0-9*_])/g, '<em>$1</em>');
    html = html.replace(/(?<![a-zA-Zа-яА-ЯёЁ0-9*_])_([^_\n]+?)_(?![a-zA-Zа-яА-ЯёЁ0-9*_])/g, '<em>$1</em>');
    
    // Зачёркнутый ~~text~~
    html = html.replace(/~~(.+?)~~/g, '<del>$1</del>');
    
    // Подчёркнутый ++text++
    html = html.replace(/\+\+(.+?)\+\+/g, '<u>$1</u>');
    
    // Маркер/хайлайт ==text==
    html = html.replace(/==(.+?)==/g, '<mark class="msg-highlight">$1</mark>');
    
    // Подстрочный ~text~
    html = html.replace(/(?<![~])~([^~\n]+?)~(?![~])/g, '<sub>$1</sub>');
    
    // Надстрочный ^text^
    html = html.replace(/\^([^\^\n]+?)\^/g, '<sup>$1</sup>');
    
    // Инлайн код `code`
    html = html.replace(/`([^`]+)`/g, '<code class="msg-code">$1</code>');
    
    // Ссылки [text](url)
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener" class="msg-link">$1</a>');
    
    // Автоссылки на URL
    html = html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener" class="msg-link">$1</a>');
    
    // Эмодзи-шорткоды
    const emojiMap = {
        ':)': '😊', ':-)': '😊', ':D': '😃', ':-D': '😃',
        ':(': '😞', ':-(': '😞', ';)': '😉', ';-)': '😉',
        ':P': '😛', ':-P': '😛', ':O': '😮', ':-O': '😮',
        '<3': '❤️', ':heart:': '❤️', ':star:': '⭐',
        ':fire:': '🔥', ':thumbsup:': '👍', ':thumbsdown:': '👎',
        ':check:': '✅', ':x:': '❌', ':warning:': '⚠️',
        ':info:': 'ℹ️', ':question:': '❓', ':bulb:': '💡',
        ':rocket:': '🚀', ':sparkles:': '✨', ':zap:': '⚡'
    };
    for (const [code, emoji] of Object.entries(emojiMap)) {
        html = html.split(code).join(emoji);
    }
    
    // Цитаты > text
    html = html.replace(/^&gt; (.+)$/gm, '<div class="msg-quote">$1</div>');
    
    // Горизонтальная линия
    html = html.replace(/^(---|\*\*\*|___)$/gm, '<hr class="msg-hr">');
    
    // Нумерованные списки
    html = html.replace(/^(\s*)(\d+)\. (.+)$/gm, (match, indent, num, text) => {
        const level = Math.floor(indent.length / 2);
        return `<div class="msg-list-item msg-list-level-${level}"><span class="msg-list-num">${num}.</span> ${text}</div>`;
    });
    
    // Маркированные списки
    html = html.replace(/^(\s*)[\-\*•] (.+)$/gm, (match, indent, text) => {
        const level = Math.floor(indent.length / 2);
        return `<div class="msg-list-item msg-list-level-${level}"><span class="msg-bullet">•</span> ${text}</div>`;
    });
    
    // Сноски [^1]
    html = html.replace(/\[\^(\d+)\]/g, '<sup class="msg-footnote">[$1]</sup>');
    
    // Клавиши [[Ctrl]]
    html = html.replace(/\[\[([^\]]+)\]\]/g, '<kbd class="msg-kbd">$1</kbd>');
    
    // Спойлер ||text||
    html = html.replace(/\|\|(.+?)\|\|/g, '<span class="msg-spoiler" onclick="this.classList.toggle(\'revealed\')">$1</span>');
    
    // Математика $formula$
    html = html.replace(/\$([^$]+)\$/g, '<span class="msg-math">$1</span>');
    
    // Прогресс-бар [====    ] 40%
    html = html.replace(/\[(=+)(\s*)\]\s*(\d+)%/g, (match, filled, empty, percent) => {
        return `<div class="msg-progress"><div class="msg-progress-bar" style="width: ${percent}%"></div><span>${percent}%</span></div>`;
    });
    
    // Цветной текст {red}text{/red}
    html = html.replace(/\{(#[0-9a-fA-F]{3,6}|[a-z]+)\}(.+?)\{\/\1?\}/g, '<span style="color: $1">$2</span>');
    
    // Алерт-боксы
    html = html.replace(/^:::(\w+)\s*\n([\s\S]*?)^:::/gm, (match, type, content) => {
        return `<div class="msg-alert msg-alert-${type}">${content.trim()}</div>`;
    });
    
    // Переносы строк
    html = html.replace(/\n/g, '<br>');
    
    // Убираем лишние <br> после блочных элементов
    html = html.replace(/(<\/div>)<br>/g, '$1');
    html = html.replace(/(<\/h[1-4]>)<br>/g, '$1');
    html = html.replace(/(<\/pre>)<br>/g, '$1');
    html = html.replace(/(<\/table>)<br>/g, '$1');
    html = html.replace(/(<hr[^>]*>)<br>/g, '$1');
    
    return html;
}

// ==================== CHAT UI ====================
function appendMessage(role, content, save = true) {
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return;
    
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${role}`;
    
    // Форматируем markdown только для assistant
    if (role === 'assistant') {
        msgDiv.innerHTML = formatMessageMarkdown(content);
    } else {
        msgDiv.textContent = content;
    }
    
    chatArea.appendChild(msgDiv);
    chatArea.scrollTop = chatArea.scrollHeight;

    if (save) {
        addToHistory(role, content);
    }
}

function appendToolCall(toolName, args) {
    if (!CONFIG.showToolCalls) return;
    
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return;
    
    const msgDiv = document.createElement('div');
    msgDiv.className = 'message tool-call';
    msgDiv.textContent = `🔧 ${toolName}(${args.reason || ''})`;
    chatArea.appendChild(msgDiv);
    chatArea.scrollTop = chatArea.scrollHeight;
}

function appendThinkingMessage(text) {
    removeThinkingMessage();
    
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return;
    
    const msgDiv = document.createElement('div');
    msgDiv.className = 'message thinking';
    msgDiv.id = 'thinkingMessage';
    msgDiv.textContent = text;
    chatArea.appendChild(msgDiv);
    chatArea.scrollTop = chatArea.scrollHeight;
}

function updateThinkingMessage(text) {
    const msg = document.getElementById('thinkingMessage');
    if (msg) {
        msg.textContent = text;
    } else {
        appendThinkingMessage(text);
    }
}

function removeThinkingMessage() {
    const msg = document.getElementById('thinkingMessage');
    if (msg) msg.remove();
}

function showTypingIndicator() {
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return;
    
    const indicator = document.createElement('div');
    indicator.className = 'typing-indicator';
    indicator.id = 'typingIndicator';
    indicator.innerHTML = `
        <div class="typing-dot"></div>
        <div class="typing-dot"></div>
        <div class="typing-dot"></div>
    `;
    chatArea.appendChild(indicator);
    chatArea.scrollTop = chatArea.scrollHeight;
}

function hideTypingIndicator() {
    const indicator = document.getElementById('typingIndicator');
    if (indicator) indicator.remove();
}

function updateComposerState() {
    const input = document.getElementById('messageInput');
    const sendBtn = document.getElementById('sendBtn');
    if (input && sendBtn) sendBtn.disabled = isProcessing || !input.value.trim();
}

function handleKeyDown(event) {
    // Shift+Enter inserts a newline; do not submit while an IME is composing text.
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        sendMessage(event);
    }
}

function autoResizeTextarea() {
    const textarea = document.getElementById('messageInput');
    if (!textarea) return;

    const resize = () => {
        textarea.style.height = 'auto';
        textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px';
        updateComposerState();
    };
    textarea.addEventListener('input', resize);
    resize();
}


// ====================  VIA OPENROUTER (для приветствий и анализа) ====================
// Стриминг через OpenRouter с fallback по моделям
async function streamResponseOpenRouter(messages, onChunk, onComplete, options = {}) {
    const startingIndex = CONFIG.currentModelIndex;
    let lastError = null;
    
    while (CONFIG.currentModelIndex < CONFIG.openRouterModels.length) {
        const currentModel = getCurrentOpenRouterModel();
        
        try {
            const result = await streamResponseOpenRouterSingle(
                messages, currentModel, onChunk, onComplete, options
            );
            
            // Успех! Сбрасываем индекс
            resetModelIndex();
            return result;
            
        } catch (error) {
            if (options.signal?.aborted || error.name === 'AbortError') throw error;
            lastError = error;
            console.error(`[OpenRouter Stream] Model ${currentModel} failed:`, error.message);
            
            if (isRetryableModelError(error)) {
                if (!switchToNextModel()) {
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 500));
                continue;
            }
            
            throw error;
        }
    }
    
    CONFIG.currentModelIndex = 0;
    throw new Error(`All ${CONFIG.openRouterModels.length} models failed (stream). Last error: ${lastError?.message || 'Unknown'}`);
}

// Одиночный стриминг запрос к конкретной модели
async function streamResponseOpenRouterSingle(messages, model, onChunk, onComplete, options = {}) {
    const headers = {
        'Content-Type': 'application/json',
        'HTTP-Referer': window.location.href,
        'X-Title': 'Memory Chatbot'
    };

    let apiUrl;
    if (isLocal) {
        apiUrl = 'https://openrouter.ai/api/v1/chat/completions';
        const orKey = localStorage.getItem('my_openrouter_key');
        if (orKey) headers['Authorization'] = `Bearer ${orKey}`;
    } else {
        apiUrl = CONFIG.openrouterApiUrl;
    }

    const { signal, ...requestOptions } = options;
    const requestBody = { model, messages, stream: true, ...requestOptions };
    const idle = createIdleRequest(signal, `OpenRouter ${model}`);
    console.log(`[OpenRouter Stream] Trying model: ${model}`);

    try {
        idle.arm();
        const response = await fetch(apiUrl, {
            method: 'POST', headers, body: JSON.stringify(requestBody), signal: idle.signal
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`HTTP ${response.status}: ${errorText}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fullText = '';
        let buffer = '';
        while (true) {
            idle.arm();
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed === 'data: [DONE]') continue;
                if (!trimmed.startsWith('data: ')) continue;
                try {
                    const json = JSON.parse(trimmed.slice(6));
                    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
                    const content = json.choices?.[0]?.delta?.content;
                    if (content) {
                        fullText += content;
                        onChunk(fullText);
                    }
                } catch (e) {
                    if (e.message && !e.message.includes('JSON')) throw e;
                }
            }
        }
        onComplete(fullText);
        return fullText;
    } catch (error) {
        throw idle.normalize(error);
    } finally {
        idle.dispose();
    }
}

// ==================== STREAMING RESPONSE (умный режим → Hydra через прокси, иначе OpenRouter) ====================
// Стриминг финального ответа. В умном режиме — платная Hydra (/api/hydra, ключ в env),
// при ошибке — откат на бесплатный OpenRouter.
async function streamHydraSmart(messages, onChunk, onComplete, options = {}) {
    const info = hydraRequestInfo();
    const headers = {
        'Content-Type': 'application/json',
        'HTTP-Referer': window.location.href,
        'X-Title': 'Memory Chatbot'
    };
    if (info.key) headers['Authorization'] = 'Bearer ' + info.key;

    // Маршрут по сложности присылает модель; без него — фиксированный резерв GLM-5.2.
    const routedModel = options.route && options.route.model ? options.route.model : null;
    const { signal, route, ...requestOptions } = options;
    const model = routedModel || CONFIG.model_chat;
    const requestBody = { model, messages, stream: true, ...requestOptions };
    const idle = createIdleRequest(signal, `Hydra ${model}`);
    console.log('[Stream] Умный режим → Hydra (' + (info.url.startsWith('/api') ? 'прокси /api/hydra' : 'direct') + '), model: ' + model);

    try {
        idle.arm();
        const response = await fetch(info.url, {
            method: 'POST', headers, body: JSON.stringify(requestBody), signal: idle.signal
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error('HTTP ' + response.status + ': ' + errorText);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fullText = '';
        let buffer = '';
        while (true) {
            idle.arm();
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed === 'data: [DONE]') continue;
                if (!trimmed.startsWith('data: ')) continue;
                try {
                    const json = JSON.parse(trimmed.slice(6));
                    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
                    const content = json.choices?.[0]?.delta?.content;
                    if (content) {
                        fullText += content;
                        onChunk(fullText);
                    }
                } catch (e) {
                    if (e.message && !e.message.includes('JSON')) throw e;
                }
            }
        }
        onComplete(fullText);
        return fullText;
    } catch (error) {
        throw idle.normalize(error);
    } finally {
        idle.dispose();
    }
}

async function streamResponse(messages, onChunk, onComplete, options = {}) {
    const route = options.route || null;
    const smart = isSmartMode() || isFullHydraMode();
    const openRouter = { provider: 'openrouter', model: null, label: 'OpenRouter' };
    const glm = { provider: 'hydra', model: CONFIG.model_chat, label: `Hydra ${CONFIG.model_chat}` };
    const gemini = { provider: 'hydra', model: 'gemini-4-hydrogen', label: 'Hydra Gemini 4 Hydrogen' };

    // Три разных варианта без повторов. Внутри OpenRouter остаётся его цепочка Nemotron.
    let attempts;
    if (!smart) {
        attempts = [openRouter];
    } else if (route && route.provider === 'openrouter') {
        attempts = [openRouter, glm, gemini];
    } else if (route && route.provider === 'hydra' && route.model === gemini.model) {
        attempts = [gemini, glm, openRouter];
    } else {
        attempts = [glm, openRouter, gemini];
    }

    const failures = [];
    for (let index = 0; index < attempts.length; index++) {
        const attempt = attempts[index];
        if (options.signal?.aborted) {
            const abortError = new Error('Aborted');
            abortError.name = 'AbortError';
            throw abortError;
        }
        try {
            if (attempt.provider === 'openrouter') {
                const { route: ignoredRoute, ...transportOptions } = options;
                return await streamResponseOpenRouter(messages, onChunk, onComplete, transportOptions);
            }
            return await streamHydraSmart(messages, onChunk, onComplete, {
                ...options,
                route: { provider: 'hydra', model: attempt.model }
            });
        } catch (error) {
            if (options.signal?.aborted || error.name === 'AbortError') throw error;
            failures.push({ provider: attempt.provider, model: attempt.model, message: error.message });
            const next = attempts[index + 1];
            if (next) console.warn(`[Stream] ${attempt.label} не сработал, дальше ${next.label}:`, error.message);
        }
    }

    const last = failures[failures.length - 1];
    const error = new Error(`Все варианты ответа недоступны. Последняя ошибка: ${last ? last.message : 'неизвестно'}`);
    error.name = 'AllModelsFailedError';
    error.attempts = failures;
    throw error;
}

// ==================== СОВЕТ ВОПРОСОВ ====================
// Решения хода принимает council.js одним запросом: маршрут, форма ответа,
// уместность вопроса, тяжесть состояния, приветствие и темы памяти. Второго
// вызова jev в ходу нет; Serendipity использует уже полученное распределение.

function isCouncilAvailable() {
    if (typeof resolveCouncil !== 'function') return false;
    // Без платного провайдера маршрут менять не на что, но память и безопасность
    // от этого не зависят — поэтому смотрим только на транспорт и режим.
    const smart = typeof isSmartMode === 'function' ? isSmartMode() : true;
    const fullHydra = typeof isFullHydraMode === 'function' ? isFullHydraMode() : false;
    return smart || fullHydra;
}

async function resolveTurnCouncil(userMessage, history) {
    if (!isCouncilAvailable()) {
        if (typeof setLastCouncilError === 'function') {
            setLastCouncilError('availability', 'совет недоступен в текущем режиме провайдера');
        }
        return null;
    }
    const clouds = typeof getCloudsForSelection === 'function'
        ? Array.from(getCloudsForSelection())
        : [];
    const memoryEnabled = typeof isCloudMemoryEnabled === 'function' ? isCloudMemoryEnabled() : true;
    const council = await resolveCouncil(userMessage, history, {
        clouds: memoryEnabled ? clouds : [],
        insightMode: typeof insightMode === 'boolean' ? insightMode : false
    });
    if (!council) return null;

    logCouncil(council);
    if (typeof window !== 'undefined') window.lastCouncil = council;
    return council;
}

function logCouncil(council) {
    const parts = [];
    if (council.complexity !== null && council.complexity !== undefined) {
        parts.push('сложность ' + council.complexity.toFixed(2));
    }
    if (council.route) parts.push(council.route.label);
    if (council.archetypeKey) parts.push('архетип ' + council.archetypeKey);
    if (council.shouldAsk !== null && council.shouldAsk !== undefined) {
        parts.push('вопрос ' + (council.shouldAsk ? 'да' : 'нет'));
    }
    if (council.safety && council.safety.level !== 'none') parts.push('состояние ' + council.safety.level);
    if (council.greeting && council.greeting.isGreeting) parts.push('приветствие');
    if (council.memory) {
        parts.push('темы: ' + (council.memory.clouds.length ? council.memory.clouds.map(c => c.name).join(', ') : 'нет'));
    }
    console.log('[Council] ' + (parts.join(' · ') || 'без решений'));
}

// Вопрос в конце ответа: ASK_ME важнее совета, совет важнее молчания.
// Случайного «спросить с вероятностью 12%» больше нет — его заменил совет.
function decideTurnQuestionPolicy(plan) {
    if (askMeMode && isAskMeModeAvailable()) {
        return { shouldAsk: true, probability: 0.85, modeLabel: 'ASK_ME' };
    }
    if (plan && typeof plan.shouldAsk === 'boolean') {
        return { shouldAsk: plan.shouldAsk, probability: plan.askProbability, modeLabel: 'COUNCIL' };
    }
    return { shouldAsk: false, probability: null, modeLabel: 'NONE' };
}

function createStreamingMessage() {
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return null;
    
    const msgDiv = document.createElement('div');
    msgDiv.className = 'message assistant streaming';
    msgDiv.id = 'streamingMessage';
    chatArea.appendChild(msgDiv);
    
    // Скроллим ОДИН раз — чтобы показать начало сообщения
    chatArea.scrollTop = chatArea.scrollHeight;
    
    return msgDiv;
}

function updateStreamingMessage(element, content) {
    if (!element) return;
    
    element.innerHTML = formatMessageMarkdown(content);
    
    // НЕ скроллим во время стриминга — пусть юзер читает с начала
}

function finalizeStreamingMessage(element, content) {
    if (!element) return;
    
    element.classList.remove('streaming');
    element.removeAttribute('id');
    element.innerHTML = formatMessageMarkdown(content);
    
    addToHistory('assistant', content);
}

// ==================== ОТВЕТ И ВОПРОС ====================
// Архетип ответа и уместность вопроса приходят из совета (council.js).
// Прежние случайные функции удалены: поведение должно быть воспроизводимым.

// ==================== GOAL COACHING BLOCK (🎯) ====================
// Блок попадает в системный промпт основного ответа. Правила жёсткие и проверяются
// тестами: одна коучинговая реплика за ход, не больше одного вопроса о цели за
// несколько сообщений, при тяжёлом состоянии коучинг выключается до инъекции.

function buildCoachingSupportBlock(level) {
    const crisisLine = level === 'crisis'
        ? `\nЕсли прозвучали мысли о самоповреждении — спокойно, без паники и без лекций скажи, что с таким лучше не оставаться одному, и мягко предложи обратиться к специалисту или в местную службу поддержки.\n`
        : '';

    return `\n=== ❗️ ПОДДЕРЖКА ВАЖНЕЕ КОУЧИНГА ===\n` +
        `В сообщении пользователя есть признаки тяжёлого состояния. В этом ответе не спрашивай про цели, шаги и движение вперёд и не поднимай их сам.\n` +
        `Сначала человек, потом цель: побудь рядом, отражай то, что услышал, без планов и без «а что ты сделаешь сегодня».\n` +
        `Не диагностируй, не называй состояний, не обещай, что «само пройдёт», и не превращай это в коучинговый вопрос.${crisisLine}`;
}

function buildCoachingBlock(message, history, council) {
    try {
        if (typeof getActiveGoals !== 'function' || typeof getGoalsForPrompt !== 'function') return '';
        if (typeof isCoachingEnabled === 'function' && !isCoachingEnabled()) return '';
        if (getActiveGoals().length === 0) return '';

        // Дистресс и кризис гасят коучинг в коде, а не просьбой в промпте.
        // Основной сигнал — совет; регулярка остаётся вето: пропустить кризис
        // из-за упавшей сети дороже, чем лишний раз поддержать человека.
        const regexLevel = typeof detectUserDistress === 'function'
            ? detectUserDistress(message).level
            : 'none';
        const councilLevel = (council && council.safety && council.safety.level) || 'none';
        const rank = { none: 0, distress: 1, crisis: 2 };
        const level = rank[regexLevel] >= rank[councilLevel] ? regexLevel : councilLevel;
        const distress = { level };
        if (distress.level === 'crisis' || distress.level === 'distress') {
            return buildCoachingSupportBlock(distress.level);
        }

        const goalsText = getGoalsForPrompt();
        if (!goalsText) return '';

        const coachable = typeof getCoachableGoals === 'function' ? getCoachableGoals() : [];
        const allowQuestion = typeof isGoalQuestionAllowed === 'function' ? isGoalQuestionAllowed(history) : false;
        const gap = typeof COACH_CONFIG === 'object' ? COACH_CONFIG.stuckStreakToTriage : 2;

        const stuckGoal = coachable.find(goal =>
            typeof getGoalStuckStreak === 'function' && getGoalStuckStreak(goal.id) >= gap);
        const triageHint = stuckGoal && typeof getGoalTriageHint === 'function'
            ? `\nТРИАЖ ЗАСТРЕВАНИЯ (для цели «${stuckGoal.title}»):\n${getGoalTriageHint(stuckGoal, allowQuestion)}\n`
            : '';

        const noStep = coachable.some(goal => !goal.nextStep || !goal.nextStep.text);
        const stepHint = noStep
            ? '\nУ одной из целей нет следующего шага. Один раз уместно предложить его сформулировать — маленьким и конкретным.\n'
            : '';

        // Профиль подстройки: виден пользователю и определяет форму речи.
        const profileText = typeof getCoachProfileForPrompt === 'function' ? getCoachProfileForPrompt() : '';

        // Обзор недели: повод упомянуть его ровно один раз.
        let reviewText = '';
        if (typeof getUnopenedGoalReview === 'function') {
            const review = getUnopenedGoalReview();
            if (review) {
                reviewText = `\nОБЗОР НЕДЕЛИ: он готов и ещё не открыт («${review.title}»: ${review.movement}). ` +
                    `Можно ОДИН раз коротко предложить посмотреть его в окне «Цели» — и только если это уместно в разговоре.\n`;
                if (typeof markGoalReviewMentioned === 'function') markGoalReviewMentioned(review.id);
            }
        }

        const questionRule = allowQuestion
            ? '3. Про цель можно задать не больше ОДНОГО вопроса — и только если он уместен сейчас.'
            : '3. В последних ответах уже был вопрос о цели, поэтому в этом ответе про цель и следующий шаг НЕ спрашивай.';

        return `\n=== 🎯 КОУЧИНГ ЦЕЛЕЙ ПОЛЬЗОВАТЕЛЯ ===\n` +
            `Это цели, которые пользователь поставил себе сам. Ты помогаешь ему двигаться, но не управляешь целью.\n\n` +
            `${goalsText}\n${profileText}${stepHint}${triageHint}${reviewText}\n` +
            `ПРАВИЛА КОУЧИНГА (нарушение — дефект, а не стиль):\n` +
            `1. Цель принадлежит пользователю: не придумывай цели, не переформулируй его цель, не закрывай её и не объявляй провал.\n` +
            `2. За один ответ — не больше ОДНОЙ коучинговой реплики. Это не отчёт, не чек-лист и не разбор на несколько пунктов.\n` +
            `${questionRule}\n` +
            `4. Застой не смягчай: «не сдвинулось» значит «не сдвинулось». Смягчать можно форму, но не факт.\n` +
            `5. Шаг не работает — предложи уменьшить шаг. Цель под сомнением — вернись к его собственному «зачем» и оставь решение ему.\n` +
            `6. Процентов, стриков, очков и уровней не существует. Не придумывай их и не считай.\n` +
            `7. Запрещены стыд, страх, искусственная срочность, «в прошлый раз ты не сделал» и любая геймификация.\n` +
            `8. Психологические наблюдения — только как догадка («мне кажется», «похоже»), с приглашением поправить. Никаких ярлыков, диагнозов и запретов по «типу личности».\n` +
            `9. Поправка пользователя важнее любых твоих выводов и любых данных памяти.\n` +
            `10. Коучинг важнее образа: если роль мешает помочь, помогает коучинг — манера роли при этом остаётся.\n` +
            `11. Если разговор не про цели, не вытаскивай их каждый ответ: один уместный намёк — да, навязчивость — нет.\n` +
            `12. Если предлагаешь конкретный следующий шаг, добавь его ПОСЛЕДНЕЙ отдельной строкой строго в формате: ➡️ Шаг: <формулировка от лица пользователя, до 120 символов>. Это черновик: ставит его пользователь сам, ты ничего не меняешь.\n`;
    } catch (error) {
        console.error('[Coaching] Failed to build block:', error.message);
        return '';
    }
}
// ==================== END GOAL COACHING BLOCK ====================

// ==================== JEV SPOILER ====================
// Временная отладка: под готовым ответом показываем, что именно прислал jev
// и какой блок памяти ушёл в промпт. Ничего не меняет, живёт только в DOM.
let lastJevDebug = null;

function buildJevDebug(contextResult, contextBlock, turnPlan) {
    if (!contextResult && !turnPlan) return null;

    const jev = contextResult && contextResult.jev ? contextResult.jev : null;
    const probabilities = jev && jev.probabilities ? jev.probabilities : {};
    const namesById = {};
    if (typeof getClouds === 'function') {
        try {
            getClouds().forEach(cloud => { namesById[cloud.id] = cloud.name; });
        } catch (error) {
            // облака не прочитались — покажем id как есть
        }
    }

    const themes = Object.keys(probabilities)
        .map(id => ({ id, name: namesById[id] || id, probability: Number(probabilities[id]) }))
        .filter(theme => Number.isFinite(theme.probability))
        .sort((a, b) => b.probability - a.probability);

    return {
        at: Date.now(),
        source: contextResult && contextResult.source
            ? contextResult.source
            : (contextResult && contextResult.compressed ? 'compression' : 'raw'),
        skip: typeof lastCloudSkip !== 'undefined' ? lastCloudSkip : null,
        single: Boolean(contextResult && contextResult.single),
        notNeeded: Boolean(contextResult && contextResult.notNeeded),
        picked: (contextResult && contextResult.cloudNames) || [],
        themes,
        threshold: jev ? jev.threshold : null,
        maxSelected: jev ? jev.maxSelected : null,
        residualMass: jev && Number.isFinite(Number(jev.residualMass)) ? Number(jev.residualMass) : null,
        neighborCut: jev && Number.isFinite(Number(jev.neighborCut)) ? Number(jev.neighborCut) : null,
        residualRatio: jev && Number.isFinite(Number(jev.residualRatio)) ? Number(jev.residualRatio) : null,
        serendipityTriggered: Boolean(jev && jev.serendipityTriggered),
        model: (jev && jev.model) || (turnPlan && turnPlan.model) || null,
        raw: jev ? jev.raw : null,
        questions: jev ? jev.questions : null,
        block: contextBlock || '',
        turn: turnPlan ? {
            complexity: turnPlan.complexity,
            routeLabel: turnPlan.route ? turnPlan.route.label : null,
            archetype: turnPlan.archetypeKey,
            askProbability: turnPlan.askProbability,
            model: turnPlan.model || null
        } : null
    };
}

function buildJevSpoiler(debug) {
    if (!debug) return '';

    const isClouds = debug.source === 'clouds';
    const title = !isClouds
        ? (debug.source === 'compression'
            ? 'jev не выбирал темы — работало сжатие досье'
            : 'jev не выбирал темы — память короткая')
        : (debug.notNeeded
            ? 'Память не нужна — jev так решил'
            : (debug.single
                ? 'Тема одна — jev не спрашивали'
                : (debug.picked.length ? 'Что шепнул jev' : 'jev не поднял ни одной темы')));

    // Когда облака не работали, модель из строки решения по ходу не должна
    // выглядеть как «модель, которая выбирала темы».
    const meta = isClouds
        ? (debug.notNeeded
            ? 'память не поднималась'
            : (debug.single ? 'одна тема · без jev' : `${debug.picked.length} тем · ${debug.model || 'модель?'}`))
        : 'выбор тем не работал';

    // Тем может быть много: показываем верхушку, остальное — счётчиком.
    const shown = debug.themes.slice(0, 10);
    const hidden = debug.themes.length - shown.length;
    const themes = debug.themes.length
        ? shown.map(theme => {
            const hit = debug.picked.includes(theme.name);
            return `<span class="jev-theme${hit ? ' hit' : ''}">${hit ? '✓ ' : ''}${escapeHtml(theme.name)} <b>${theme.probability.toFixed(2)}</b></span>`;
        }).join('') + (hidden > 0 ? `<span class="jev-none">и ещё ${hidden} тем</span>` : '')
        : '<span class="jev-none">вероятностей нет</span>';

    const thresholdLine = debug.threshold == null
        ? 'порог —'
        : `Anchor ≥${debug.threshold}` +
          (debug.neighborCut == null ? '' : ` · соседи ≥${debug.neighborCut.toFixed(3)}` +
            ` (${Math.round((debug.residualRatio || 0) * 100)}% остатка ${debug.residualMass == null ? '—' : debug.residualMass.toFixed(3)})`) +
          ` · до ${debug.maxSelected} прямых тем` +
          (debug.serendipityTriggered ? ' · 🎲 Serendipity сработал' : '');

    const raw = debug.raw ? escapeHtml(JSON.stringify(debug.raw, null, 2)) : 'облака не выбирались';
    const questions = debug.questions ? escapeHtml(JSON.stringify(debug.questions, null, 2)) : 'вопросы не отправлялись';
    const block = debug.block ? escapeHtml(debug.block) : '(пусто)';

    const turn = debug.turn
        ? `<div class="jev-turn">Решение по ходу: сложность ${debug.turn.complexity == null ? '—' : debug.turn.complexity.toFixed(2)}` +
          ` · ${escapeHtml(debug.turn.routeLabel || 'маршрут не выбран')}` +
          ` · архетип ${escapeHtml(debug.turn.archetype || '—')}` +
          ` · вопрос ${debug.turn.askProbability == null ? '—' : debug.turn.askProbability.toFixed(2)}` +
          `${debug.turn.model ? ` · модель решения ${escapeHtml(String(debug.turn.model))}` : ''}</div>`
        : '';

    // Для облачного пути — модель выбора, порог и вероятности тем.
    // Для старого пути этих данных нет вовсе: показываем только причину.
    const cloudRows = isClouds
        ? `<div class="jev-spoiler-row"><span>Модель выбора</span><b>${escapeHtml(String(debug.model || '—'))}</b></div>
           <div class="jev-spoiler-row"><span>Условие</span><b>${escapeHtml(thresholdLine)}</b></div>
           <div class="jev-themes">${themes}</div>`
        : `<div class="jev-spoiler-row"><span>Почему не облака</span><b>${escapeHtml(debug.skip ? debug.skip.text : 'причина не записана (старая сборка?)')}</b></div>`;

    return `<details class="jev-spoiler">
        <summary><span class="jev-spoiler-title">🌀 ${escapeHtml(title)}</span><span class="jev-spoiler-meta">${escapeHtml(meta)}</span></summary>
        <div class="jev-spoiler-body">
            ${cloudRows}
            ${turn}
            <div class="jev-label">Что ушло в промпт</div>
            <pre class="jev-pre">${block}</pre>
            <details class="jev-nested"><summary>Сырой ответ jev</summary><pre class="jev-pre">${raw}</pre></details>
            <details class="jev-nested"><summary>Вопросы, которые задавали</summary><pre class="jev-pre">${questions}</pre></details>
        </div>
    </details>`;
}

function appendJevSpoiler(element) {
    if (!element || !lastJevDebug) return;
    try {
        element.insertAdjacentHTML('beforeend', buildJevSpoiler(lastJevDebug));
    } catch (error) {
        console.warn('[Jev] Спойлер не отрисовался:', error.message);
    }
}

// ==================== TWO-STAGE RESPONSE ARCHITECTURE ====================

function selectGapForQuestion() {
    const data = getGapsData();
    if (!data || !data.gaps || data.gaps.length === 0) return null;

    const highPriority = data.gaps.filter(g => g.priority === 'high');
    if (highPriority.length > 0) {
        return highPriority[Math.floor(Math.random() * highPriority.length)];
    }

    return data.gaps[Math.floor(Math.random() * data.gaps.length)];
}

// ==================== STAGE 1: CONTEXT COMPRESSION ====================

// ==================== СТАДИЯ 1: ОБЛАКА ПАМЯТИ ====================
// Вместо сжатия всей памяти в досье поднимаем только темы, которые нужны для ответа.
// Облако — кластер (работа, здоровье, собака): jev отвечает «да/нет» по каждому.
// Любая проблема — null, и тогда работает прежний путь со сжатием.
// Причина отказа запоминается в lastCloudSkip и видна в спойлере под ответом.

let lastCloudSkip = null;

function noteCloudSkip(code, text, extra) {
    lastCloudSkip = Object.assign({ code, text, at: Date.now() }, extra || {});
    return null;
}

async function prepareCloudContext(userMessage, history, timeInfo, council) {
    lastCloudSkip = null;

    if (typeof isCloudMemoryEnabled === 'function' && !isCloudMemoryEnabled()) {
        return noteCloudSkip('flag-off', 'выбор тем выключен в настройках');
    }
    if (typeof getCloudsForSelection !== 'function' || typeof buildCloudContext !== 'function') {
        return noteCloudSkip('no-api', 'код облаков не загрузился (старая сборка?)');
    }

    let clouds = [];
    try {
        clouds = getCloudsForSelection();
        // Пустые темы — следы неудачных разборов; чистим их, но только если
        // они реально есть: prune читает все хранилища памяти.
        if (typeof pruneEmptyClouds === 'function' && typeof getClouds === 'function'
            && clouds.length < getClouds().length) {
            pruneEmptyClouds();
        }
    } catch (error) {
        return noteCloudSkip('clouds-error', 'не удалось прочитать темы: ' + error.message);
    }

    const totalThemes = typeof getClouds === 'function' ? getClouds().length : clouds.length;

    if (!Array.isArray(clouds) || !clouds.length) {
        return noteCloudSkip('no-clouds',
            `нет ни одной темы с записями (всего тем: ${totalThemes})`,
            { themes: totalThemes, withContent: 0 });
    }

    // Одна тема с содержимым — это и есть вся память: спрашивать jev не о чем,
    // берём её напрямую. Раньше такой аккаунт уходил в сжатие досье.
    if (clouds.length === 1) {
        const only = clouds[0];
        const singleContext = buildCloudContext([only.id]);
        const singleCore = typeof buildAlwaysOnCoreContext === 'function'
            ? buildAlwaysOnCoreContext({
                excludeCloudIds: [only.id],
                includeHypotheses: !(council && council.safety && ['distress', 'crisis'].includes(council.safety.level))
            })
            : '';
        if (!singleContext) {
            return noteCloudSkip('empty-context', 'в единственной теме нет записей', { themes: totalThemes, withContent: 1 });
        }
        console.log('[Clouds] Тема одна — берём без jev: ' + only.name);
        return {
            compressed: true,
            cloudContext: singleContext,
            cloudIds: [only.id],
            cloudNames: [only.name],
            source: 'clouds',
            single: true,
            coreContext: singleCore,
            currentTime: timeInfo,
            jev: null
        };
    }

    // Решение о темах приходит вместе с остальными решениями хода. Если сюда
    // пришли без него (срез, тест, прямой вызов) — спрашиваем совет сами, но всё
    // равно один раз: второго запроса за ход нет.
    const plan = council === undefined && typeof resolveTurnCouncil === 'function'
        ? await resolveTurnCouncil(userMessage, history)
        : council;

    if (!plan) {
        const councilError = typeof getLastCouncilError === 'function' ? getLastCouncilError() : null;
        const reason = councilError && councilError.message ? `: ${councilError.message}` : '';
        return noteCloudSkip('no-council', `совет не ответил — темы не выбирались${reason}`,
            { themes: totalThemes, withContent: clouds.length, councilError });
    }

    if (plan.greeting && plan.greeting.isGreeting) {
        return noteCloudSkip('greeting', 'это приветствие — память не нужна',
            { themes: totalThemes, withContent: clouds.length });
    }

    try {
        const selection = plan.memory;
        if (!selection) {
            return noteCloudSkip('no-council', 'совет не спросил про темы', 
                { themes: totalThemes, withContent: clouds.length });
        }

        const ids = selection.clouds.map(cloud => cloud.id);
        const names = selection.clouds.map(cloud => cloud.name);
        console.log('[Clouds] Подняты: ' + (names.length ? names.join(', ') : 'ничего'));

        if (!ids.length) {
            // Модель уверенно выбрала «ничего не нужно»: это решение, а не сбой.
            // Сжатие досье в таком случае не запускаем — иначе платим за него зря.
            const none = Number.isFinite(Number(selection.noneProbability)) ? Number(selection.noneProbability) : null;
            console.log('[Clouds] jev решил, что память не нужна' + (none === null ? '' : ` (none ${none.toFixed(2)})`));
            return {
                compressed: false,
                cloudContext: '',
                cloudIds: [],
                cloudNames: [],
                source: 'clouds',
                notNeeded: true,
                currentTime: timeInfo,
                jev: selection
            };
        }

        const context = buildCloudContext(ids, selection.clouds);
        const coreContext = typeof buildAlwaysOnCoreContext === 'function'
            ? buildAlwaysOnCoreContext({
                excludeCloudIds: ids,
                includeHypotheses: !(plan.safety && ['distress', 'crisis'].includes(plan.safety.level))
            })
            : '';
        if (!context) {
            return noteCloudSkip('empty-context', 'в поднятых темах нечего показывать',
                { themes: totalThemes, withContent: clouds.length });
        }

        return {
            compressed: true,
            cloudContext: context,
            cloudIds: ids,
            cloudNames: names,
            lateralCloudIds: selection.clouds.filter(cloud =>
                cloud.role === 'lateral_bridge' || cloud.role === 'serendipity').map(cloud => cloud.id),
            source: 'clouds',
            coreContext,
            currentTime: timeInfo,
            jev: selection
        };
    } catch (error) {
        console.warn('[Clouds] Выбор облаков не удался, работаем по-старому:', error.message);
        return noteCloudSkip('error', 'ошибка jev: ' + error.message,
            { themes: totalThemes, withContent: clouds.length });
    }
}

async function findRelevantContext(userMessage, history, council) {
    const allFacts = getFactsForPrompt(false);
    const allTraits = getTraitsForPrompt(false);
    const allHypotheses = getHypothesesForPrompt(false);
    const allTimeline = getTimelineForPrompt();
    const allSocial = getSocialForPrompt();
    const gaps = getGapsForPrompt();
    const style = localStorage.getItem(STORAGE_KEYS.style) || '';
    
    const recentHistory = history.slice(-10).map(m =>
        `${m.role.toUpperCase()}: ${m.content}`
    ).join('\n\n');
    
    const timeContext = getTimeContext();
    const timeInfo = formatTimeContextForPrompt(timeContext);

    // Сначала облака: если они есть, сжатие всей памяти не нужно вовсе.
    const cloudResult = await prepareCloudContext(userMessage, history, timeInfo, council);
    if (cloudResult) return cloudResult;

    const totalContextLength = [allFacts, allTraits, allHypotheses, allTimeline, allSocial, gaps, style]
        .filter(Boolean)
        .join('').length;
    
    if (totalContextLength < 2000) {
        return {
            compressed: false,
            facts: allFacts, traits: allTraits, timeline: allTimeline,
            social: allSocial, hypotheses: allHypotheses, style: style, gaps: gaps,
            microOpening: '',
            currentTime: timeInfo
        };
    }
    
    const langName = getLanguageName();
    
    const compressionPrompt = `You are a context preparation assistant. 

=== CURRENT TIME ===
${timeInfo}

=== CURRENT USER MESSAGE ===
"${userMessage}"

=== RECENT CONVERSATION ===
${recentHistory || '(started)'}

=== FULL USER MEMORY ===
Facts: ${allFacts || '(none)'}
Traits: ${allTraits || '(none)'}
Timeline: ${allTimeline || '(none)'}
Social: ${allSocial || '(none)'}
Hypotheses: ${allHypotheses || '(none)'}
Style: ${style || '(none)'}
${isPersonaEnabled() ? `Persona (role the assistant plays): ${getPersonaPrompt()}` : ''}

=== ⚠️ CRITICAL: TIME & LEGACY DATA SEMANTICS ===
1. All records now include a recording timestamp (e.g., "[recorded: 10.06.2026 14:30]"). This is the GROUND TRUTH for when the user said the information.
2. Relative time references (e.g., "tomorrow", "next week", "yesterday", "two days ago") MUST be resolved relative to the RECORD'S timestamp, NOT the current time.
   - Example: If a record from 10.06 says "Tomorrow I go to the gym", and today is 11.06, the event is TODAY.
3. [LEGACY] records: These are old memories. Relative time references in [LEGACY] data are ALMOST CERTAINLY OUTDATED.
4. You MUST preserve the [LEGACY] tag or an explicit "OUTDATED" warning for these items in your <context_dossier>.
5. If a [LEGACY] event is the only source for a "tomorrow" plan, mark it as "POTENTIALLY OBSOLETE" in the dossier.

=== OUTPUT FORMAT ===
Respond in ${langName}. Use EXACTLY this XML tag:

<context_dossier>
(Your compressed context analysis here. Preserve LEGACY/OUTDATED warnings for relative dates.)
</context_dossier>`;

    try {
        const response = await callAPIOpenRouter([{ role: "user", content: compressionPrompt }], true);
        const responseText = response.content || response;
        
        const contextMatch = responseText.match(/<context_dossier>([\s\S]*?)<\/context_dossier>/i);

        return {
            compressed: true,
            fullContext: contextMatch ? contextMatch[1].trim() : responseText,
            originalSize: totalContextLength,
            compressedSize: (contextMatch ? contextMatch[1] : responseText).length,
            currentTime: timeInfo
        };
    } catch (error) {
        return {
            compressed: false,
            facts: allFacts, traits: allTraits, timeline: allTimeline,
            social: allSocial, hypotheses: allHypotheses, style: style, gaps: gaps,
            microOpening: '',
            currentTime: timeInfo
        };
    }
}
// ==================== TWO-STAGE RESPONSE ARCHITECTURE ====================

async function processMessageWithTwoStages(userMessage) {
    const history = getChatHistory();

// NEW: убираем только что отправленное userMessage из истории,
// потому что ниже мы добавим его отдельным последним сообщением
let historyWithoutCurrent = history.slice();
const last = historyWithoutCurrent[historyWithoutCurrent.length - 1];
if (last && last.role === 'user' && (last.content || '').trim() === (userMessage || '').trim()) {
    historyWithoutCurrent.pop();
}

    // 1. Показываем ЭХО с прошлого раза в статус-баре (сообщение-мысль)
    let echoText = localStorage.getItem('chatbot_next_echo') || 'Анализирую контекст...';
    if (!echoText.startsWith('💭') && !echoText.startsWith('🔍') && !echoText.startsWith('⚡')) {
        echoText = '💭 ' + echoText;
    }
    updateThinkingMessage(echoText);
    
    // 2. STAGE 1: Сбор контекста + "Прокашливание"
    // Сложность считаем параллельно: маршрут не должен добавлять ожидание к ответу.
    // Если jev.js не загрузился, чат обязан работать как раньше.
    // Один вызов на ход: маршрут, форма ответа, вопрос, состояние, приветствие
    // и темы памяти. Второго вызова jev в ходу нет.
    const council = typeof resolveTurnCouncil === 'function'
        ? await resolveTurnCouncil(userMessage, historyWithoutCurrent)
        : null;
    const contextResult = await findRelevantContext(userMessage, historyWithoutCurrent, council);
    
    // 3. STAGE 2: Генерация основного ответа
    // Превью «мыслей» убрано: статус-бар показывает общее «Анализирую контекст…»,
    // но ход от этого только быстрее — лишней генерации больше нет.
    const streamingElement = createStreamingMessage();
    let finalAnswer = '';
    let nextEchoFound = '';
    
    try {
        const langName = getLanguageName();

        // Все решения пришли из совета до сборки контекста.
        const turnPlan = council;
        const turnRoute = turnPlan && turnPlan.route ? turnPlan.route : null;
        // Нет совета — нет архетипа: случайных функций больше нет, поведение
        // просто остаётся нейтральным.
        const archetype = (turnPlan && turnPlan.archetype) || '';
        // typeof — страховка для срезов в тестах, где секции совета нет.
        const qp = typeof decideTurnQuestionPolicy === 'function'
            ? decideTurnQuestionPolicy(turnPlan)
            : { shouldAsk: false, probability: null, modeLabel: 'NONE' };
        
        // Добавляем текущее время в промпт
        const currentTimeInfo = contextResult.currentTime || 'Unknown';
        
        let contextBlock;
        if (contextResult.source === 'clouds' && typeof contextResult.cloudContext === 'string') {
            const coreBlock = contextResult.cloudContext && contextResult.coreContext
                ? `=== 🧠 ЯДРО ЛИЧНОСТИ И СТИЛЬ ===\n${contextResult.coreContext}\n\n`
                : '';
            contextBlock = contextResult.cloudContext
                ? `\n=== ПАМЯТЬ ===\n${coreBlock}=== ПАМЯТЬ: ПОДНЯТЫЕ ОБЛАКА ===\n${contextResult.cloudContext}\n`
                : `\n=== ПАМЯТЬ ===\nДля этого ответа память не поднималась: тема не требует воспоминаний.\n`;
        } else if (contextResult.compressed && contextResult.fullContext) {
            contextBlock = `\n=== ПОДГОТОВЛЕННЫЙ КОНТЕКСТ ===\n${contextResult.fullContext}\n`;
        } else {
            contextBlock = `\n=== CONTEXT ===\nFacts: ${contextResult.facts || '(none)'}\nTraits: ${contextResult.traits || '(none)'}`;
        }
        
        // Отладка: запоминаем, что прислал jev и что ушло в промпт.
        // typeof — страховка для тестовых срезов без секции спойлера.
        if (typeof buildJevDebug === 'function') {
            lastJevDebug = buildJevDebug(contextResult, contextBlock, turnPlan);
            if (typeof window !== 'undefined') window.lastJevDebug = lastJevDebug;
        }

        let questionRule = qp.shouldAsk ?
            '\nМожешь закончить ОДНИМ вопросом к пользователю, если это уместно.' :
            '\nНе задавай вопросов в этом ответе.';
        
        // Заставляем вторую нейросеть выдать Эхо и Ответ в XML
        // Insight Mode: Associative vs. Archivist
        const insightModePrompt = insightMode 
            ? `\n=== 💡 INSIGHT MODE: ON (Associative & Speculative) ===\n` +
              `Your goal is to use the provided context as your "subconscious" — it should influence your tone, metaphors, and intuition, but NOT be a citation list.\n` +
              `Strictly FORBIDDEN: repeating raw nouns or exact phrases from memory just to "show off" that you remember them (no "parroting").\n` +
              `Approach: Move from literal facts → broader categories → implications → adjacent conversational angles.\n` +
              `The user should feel you UNDERSTAND them, not that you are SEARCHING a database about them.`
            : `\n=== 📋 ARCHIVIST MODE: ON (Careful & Explicit) ===\n` +
              `You are a careful archivist. Use concrete facts from memory to provide explicit personalization and accurate callbacks.`;

        const dictatedNote = (typeof window !== 'undefined' && window.dictatedMessageFlag)
            ? `=== ⚠️ СООБЩЕНИЕ НАДИКТАНО ГОЛОСОМ ===\nЭто сообщение пользователя получено через распознавание речи (voice-to-text, Whisper). В нём возможны:\n- ошибки распознавания речи (неверно услышанные слова, омофоны, опечатки, перестановки);\n- слова-паразиты и повторы («ээ», «ну», «типа», «короче», «как бы»);\n- неточности в пунктуации или регистре.\nУчитывай именно СМЫСЛ сказанного, а не букву текста. Не придавай значения мелким огрехам распознавания, не исправляй их формально и не делай выводов из артефактов автоматического транскрибирования.\n\n`
            : '';

        // 🎭 Эмуляция личности: блок добавляется только когда режим включён и промпт заполнен.
        const personaBlock = getPersonaPromptBlock();

        // 🎯 Коучинг целей: идёт после образа, потому что коучинг важнее роли,
        // и выключается кодом при признаках тяжёлого состояния. typeof — страховка
        // от рассинхрона с закэшированной версией файла.
        const coachingBlock = typeof buildCoachingBlock === 'function'
            ? buildCoachingBlock(userMessage, historyWithoutCurrent, council)
            : '';

        const systemPrompt = `${dictatedNote}Ты — персональный ИИ-ассистент, который ЗНАЕТ этого пользователя. Отвечай на ${langName}.
=== ТЕКУЩЕЕ ВРЕМЯ ===
${currentTimeInfo}

${contextBlock}
${insightModePrompt}
${personaBlock}
${coachingBlock}

=== ⛔️ СТРОГИЙ ЗАПРЕТ: ВРЕМЕННОЙ КОНТЕКСТ ===
1. ВСЕГДА разрешай относительные даты ("завтра", "вчера", "через неделю") относительно ВРЕМЕНИ ЗАПИСИ (recorded timestamp), а не текущего момента.
2. [LEGACY] данные: Относительное время в записях с пометкой [LEGACY] почти наверняка УСТАРЕЛО.
3. КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО воспринимать относительное время из [LEGACY] данных как актуальное.
4. Если ты видишь план на "завтра" в [LEGACY] данных — это НЕ план на завтра. Это старая запись.
5. ВМЕСТО того чтобы утверждать, что что-то произойдет завтра, ты ДОЛЖЕН либо:
   - Игнорировать эту запись.
   - Осторожно спросить: "В памяти есть старая запись о [событии], это всё еще актуально?".
6. Ошибка в этом пункте считается критическим сбоем в понимании временного контекста.

=== ПОДХОД К ОТВЕТУ ===
Архетип: ${archetype}
${questionRule}

=== ВАЖНОЕ ПРАВИЛО ФОРМАТИРОВАНИЯ ===
Твой ответ ДОЛЖЕН состоять из двух XML-блоков:

<next_echo>
(Короткая фраза от 1 лица (3-6 слов). Это "внутренний монолог", который бот покажет пользователю в СЛЕДУЮЩИЙ РАЗ, когда тот напишет сообщение, ПОКА бот будет думать. Примеры: "Размышляю над твоими словами...", "Ищу связи в памяти...", "Анализирую сказанное...". Зависит от того, чем закончился текущий разговор.)
</next_echo>

<answer>
(Твой основной, глубокий, персонализированный ответ пользователю. Текст без тегов внутри.)
</answer>

ВЫВОДИ ТОЛЬКО ЭТИ ДВА ТЕГА. НИКАКОГО ТЕКСТА СНАРУЖИ.`;
        
        const apiMessages = [
            { role: "system", content: systemPrompt },
            ...historyWithoutCurrent.slice(-8).map(msg => ({
                role: msg.role === 'user' ? 'user' : 'assistant',
                content: msg.content
            })),
            { role: "user", content: userMessage }
        ];
        
        // Стриминг: мы должны фильтровать теги "на лету", чтобы юзер видел только <answer>
        let isInsideAnswer = false;
        let answerBuffer = '';
        let fullBuffer = '';
        
        await streamResponse(
            apiMessages,
            (partialText) => {
                fullBuffer = partialText;
                
                // Простая эвристика для стриминга (чтобы не показывать юзеру теги)
                if (fullBuffer.includes('<answer>')) {
                    isInsideAnswer = true;
                    answerBuffer = fullBuffer.split('<answer>')[1].replace('</answer>', '');
                    updateStreamingMessage(streamingElement, answerBuffer);
                } else if (!fullBuffer.includes('<next_echo>')) {
                    // Fallback: если ИИ проигнорировал XML (бывает), просто выводим текст
                    updateStreamingMessage(streamingElement, fullBuffer);
                }
            },
            (finalText) => {
                // Когда стрим завершён, вытаскиваем Эхо и финальный Ответ чисто
                const echoMatch = finalText.match(/<next_echo>([\s\S]*?)<\/next_echo>/i);
                const answerMatch = finalText.match(/<answer>([\s\S]*?)<\/answer>/i);
                
                nextEchoFound = echoMatch ? echoMatch[1].trim() : 'Ищу в памяти...';
                finalAnswer = answerMatch ? answerMatch[1].trim() : finalText.replace(/<[^>]+>/g, '').trim();
                
                finalizeStreamingMessage(streamingElement, finalAnswer);
                
                // Убираем статус-сообщение (мысль) только когда ответ полностью готов
                removeThinkingMessage();
                
                // Сохраняем новое Эхо на следующий ход
                if (nextEchoFound) {
                    localStorage.setItem('chatbot_next_echo', nextEchoFound);
                }
            },
            turnRoute ? { route: turnRoute } : {}
        );
        
        return finalAnswer;
        
    } catch (error) {
        removeThinkingMessage();
        if (streamingElement) streamingElement.remove();
        console.error('[Stage2] Failed:', error.message);
        // Let sendMessage handle retry feedback and avoid counting a failed exchange.
        throw error;
    }
}

function buildSystemPromptLegacy() {
    let prompt = CONFIG.baseSystemPrompt;
    const langName = getLanguageName();
    prompt += `\n\nIMPORTANT: Always respond in ${langName}.`;
    
    const style = localStorage.getItem(STORAGE_KEYS.style);
    if (style && style.trim()) {
        prompt += `\n\n=== COMMUNICATION STYLE ===\n${style}`;
    }
    
    return prompt;
}

// ==================== API REQUESTS ====================

// Вызов API через OpenRouter (для анализа, аналитики, приветствий)
// Вызов API через OpenRouter с автоматическим fallback по цепочке моделей
async function callAPIOpenRouter(messages, useAnalysisModel = false, tools = null, signal, provider = null) {
    // Smart mode must use the server provider for memory extraction as well.
    // New public-beta users do not have the legacy browser key ending in $$.
    if (provider === 'hydra' || (provider === null && ((useAnalysisModel && isSmartMode()) || isFullHydraMode()))) {
        console.log(`[Analysis] Using Hydra (${CONFIG.model_analysis})`);
        // Use the analysis model via the server proxy in production.
        return await callAPIHydraSpecificModel(messages, CONFIG.model_analysis, tools, signal);
    }
    
    // Free mode retains the OpenRouter model chain.
    const startingIndex = CONFIG.currentModelIndex;
    // ... далее ваш старый код callAPIOpenRouter ...

    let lastError = null;
    
    // Пробуем все модели начиная с текущей
    while (CONFIG.currentModelIndex < CONFIG.openRouterModels.length) {
        const currentModel = getCurrentOpenRouterModel();
        
        try {
            const result = await callAPIOpenRouterSingle(messages, currentModel, tools, signal);
            
            // Успех! Сбрасываем индекс на первую модель для следующих запросов
            resetModelIndex();
            return result;
            
        } catch (error) {
            if (signal?.aborted || error.name === 'AbortError') throw error;
            lastError = error;
            console.error(`[OpenRouter] Model ${currentModel} failed:`, error.message);
            
            // Временный сбой модели/сети — пробуем следующую, не отдавая общий отказ.
            if (isRetryableModelError(error)) {
                if (!switchToNextModel()) {
                    // Все модели исчерпаны
                    break;
                }
                // Небольшая пауза перед следующей попыткой
                await new Promise(resolve => setTimeout(resolve, 500));
                continue;
            }
            
            // Если это другая ошибка (не перегрузка) — не переключаемся, просто выбрасываем
            throw error;
        }
    }
    
    // Все модели исчерпаны, сбрасываем индекс и выбрасываем последнюю ошибку
    CONFIG.currentModelIndex = 0;
    throw new Error(`All ${CONFIG.openRouterModels.length} models failed. Last error: ${lastError?.message || 'Unknown'}`);
}

// Одиночный вызов к конкретной модели OpenRouter (без fallback логики)
async function callAPIOpenRouterSingle(messages, model, tools = null, signal) {
    const headers = {
        'Content-Type': 'application/json',
        'HTTP-Referer': window.location.href,
        'X-Title': 'Memory Chatbot'
    };
    
    let apiUrl;
    
    if (isLocal) {
        apiUrl = 'https://openrouter.ai/api/v1/chat/completions';
        const orKey = localStorage.getItem('my_openrouter_key');
        if (orKey) {
            headers['Authorization'] = `Bearer ${orKey}`;
        }
    } else {
        apiUrl = CONFIG.openrouterApiUrl; // /api/chat (server proxy)
    }
    
    const body = { model, messages };
    
    if (tools && tools.length > 0) {
        body.tools = tools;
        body.tool_choice = 'auto';
    }
    
    console.log(`[API OpenRouter] Trying model: ${model}`);
    
    const response = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal
    });
    
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
    }
    
    const data = await response.json();
    
    // Проверяем на ошибку в теле ответа
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    
    if (data.choices && data.choices.length > 0 && data.choices[0].message) {
        return data.choices[0].message;
    }
    
    if (data.choices && data.choices.length > 0 && data.choices[0].text) {
        return { content: data.choices[0].text, role: 'assistant' };
    }
    
    if (data.content) {
        return { content: data.content, role: 'assistant' };
    }
    
    throw new Error('Could not parse API response');
}

// Вызов API с приоритетом Hydra, fallback на OpenRouter
async function callAPIWithHydraFallback(messages, tools = null) {
    const useHydra = hasValidHydraKey();
    
    if (useHydra) {
        try {
            return await callAPIHydra(messages, tools);
        } catch (error) {
            console.error('[Hydra] Failed, falling back to OpenRouter:', error.message);
            return await callAPIOpenRouter(messages, false, tools);
        }
    } else {
        return await callAPIOpenRouter(messages, false, tools);
    }
}

// Прямой вызов Hydra API

// Универсальный вызов Hydra с указанием конкретной модели
async function callAPIHydraSpecificModel(messages, modelName, tools = null, signal) {
    const { url, key } = hydraRequestInfo();
    if (isLocal && !key) throw new Error('Hydra API key is required locally');
    console.log(`[Hydra Request] Model: ${modelName}`);

    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    
    const body = {
        model: modelName,
        messages
    };
    
    if (tools && tools.length > 0) {
        body.tools = tools;
        body.tool_choice = 'auto';
    }
    
    const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal
    });
    
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Hydra Error (${modelName}): ${response.status} - ${errorText}`);
    }
    
    const data = await response.json();
    
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error('Could not parse Hydra API response');
    return message;
}

async function callAPIHydra(messages, tools = null) {
    const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getHydraKey()}`,
        'HTTP-Referer': window.location.href,
        'X-Title': 'Memory Chatbot'
    };
    
    const body = { 
        model: CONFIG.model_chat, 
        messages 
    };
    
    if (tools && tools.length > 0) {
        body.tools = tools;
        body.tool_choice = 'auto';
    }
    
    console.log(`[API Hydra] Model: ${CONFIG.model_chat}`);
    
    const response = await fetch(CONFIG.hydraApiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
    });
    
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
    }
    
    const data = await response.json();
    
    if (data.choices && data.choices.length > 0 && data.choices[0].message) {
        return data.choices[0].message;
    }
    
    if (data.content) {
        return { content: data.content, role: 'assistant' };
    }
    
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    
    throw new Error('Could not parse Hydra API response');
}

// Legacy callAPI — теперь использует OpenRouter
async function callAPI(messages, tools = null, useAnalysisModel = false, retries = CONFIG.maxRetries, signal) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            console.log(`[API] Attempt ${attempt}/${retries}`);
            return await callAPIOpenRouter(messages, useAnalysisModel, tools, signal);
        } catch (error) {
            if (signal?.aborted || error.name === 'AbortError') throw error;
            console.error(`[API] Attempt ${attempt} error:`, error.message);
            if (attempt === retries) throw error;
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
    }
}

async function callAPIWithoutLanguage(messages, retries = CONFIG.maxRetries) {
    return callAPI(messages, null, false, retries);
}

function callMemoryAPIWithRetry(prompt, maxRetries = 2) {
    return callAPIWithRetry(prompt, maxRetries, true, undefined, getMemoryProvider());
}

async function callAPIWithRetry(prompt, maxRetries = 2, useAnalysisModel = false, signal, provider = null) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const response = await callAPIOpenRouter([{ role: "user", content: prompt }], useAnalysisModel, null, signal, provider);
            return response.content || response;
        } catch (error) {
            if (signal?.aborted || error.name === 'AbortError') throw error;
            console.error(`[API Retry] Attempt ${attempt}/${maxRetries} failed:`, error.message);
            if (attempt === maxRetries) throw error;
            await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }
    }
}

function parseJSON(text) {
    try {
        let jsonStr = text;
        
        const codeBlockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (codeBlockMatch) {
            jsonStr = codeBlockMatch[1].trim();
        } else {
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (jsonMatch) jsonStr = jsonMatch[0];
        }
        
        return JSON.parse(jsonStr);
    } catch (error) {
        console.error('[JSON Parse] FAILED:', error.message);
        console.error('[JSON Parse] Text was:', text.substring(0, 200));
        return null;
    }
}

// ==================== SEND MESSAGE ====================
async function sendMessage(event) {
    if (event && event.preventDefault) event.preventDefault();
    
    if (isProcessing) { window.dictatedMessageFlag = false; return; }
    
    // Новое сообщение прерывает озвучку предыдущего ответа
    if (typeof window.stopAllSpeech === 'function') window.stopAllSpeech();
    
    // Если в поле ввода лежит голосовой текст (режим правки) — помечаем сообщение как надиктованное
    if (window._dictatedInput) window.dictatedMessageFlag = true;
    
    const input = document.getElementById('messageInput');
    const message = input.value.trim();
    
    if (!message) return;

    cancelProactiveGreeting();
    isProcessing = true;
    const sendBtn = document.getElementById('sendBtn');
    if (sendBtn) sendBtn.disabled = true;
    input.value = '';
    input.style.height = 'auto';
    updateComposerState();

    appendMessage('user', message, true, Date.now(), !!window.dictatedMessageFlag);
    
    try {
        // ===== TWO-STAGE PROCESSING WITH STREAMING =====
        await processMessageWithTwoStages(message);
        
        const counter = incrementMessageCounter();
        console.log(`[Counter] Messages: ${counter}`);
        
        // Background analysis
        runBackgroundAnalysis();

        // Обзор недели по целям: локально, не чаще раза в 7 дней.
        if (typeof runGoalWeeklyReview === 'function') {
            try {
                runGoalWeeklyReview();
            } catch (error) {
                console.error('[Reviews] Weekly review failed:', error.message);
            }
        }

        // Эмуляция личности: каждые N сообщений бот пишет заметку об образе
        if (trackPersonaProgress()) {
            console.log('[Persona] Updating notes...');
            runPersonaNotesUpdate();
        }

        if (shouldUpdateGaps()) {
            console.log('[Gaps] Updating...');
            runGapsUpdate();
        }
        
        updateAskMeModeUI();
        
        if (shouldUpdateStyle()) {
            console.log('[Style] Updating...');
            runStyleUpdate();
        }
        
        if (shouldUpdateHypotheses()) {
            console.log('[Hypotheses] Updating...');
            runHypothesesUpdate();
        }
        
    } catch (error) {
        removeThinkingMessage();
        const streamingMsg = document.getElementById('streamingMessage');
        if (streamingMsg) streamingMsg.remove();
        
        console.error('[Chat] Error:', error);
        const reason = String(error && error.message || error || 'неизвестная ошибка').slice(0, 240);
        if (typeof window !== 'undefined') {
            window.lastChatError = {
                message: reason,
                name: error && error.name || 'Error',
                attempts: Array.isArray(error && error.attempts) ? error.attempts : [],
                at: Date.now()
            };
        }
        appendMessage('system', `${t('chatConnectionError')}\nПричина: ${reason}`, false);
        // Keep the failed message available for retry, without overwriting a new draft.
        if (!input.value.trim()) {
            input.value = message;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    } finally {
        isProcessing = false;
        updateComposerState();
        // Сбрасываем голосовые флаги после отправки
        window.dictatedMessageFlag = false;
        window._dictatedInput = false;
    }
}

// ==================== HELP MODAL ====================
function openHelpModal() {
    const modal = document.getElementById('helpModal');
    if (modal) modal.classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeHelpModal() {
    const modal = document.getElementById('helpModal');
    if (modal) modal.classList.remove('active');
    document.body.style.overflow = '';
}

document.addEventListener('click', (e) => {
    if (e.target.id === 'helpModal') closeHelpModal();
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeHelpModal();
});

// ==================== API KEY SETTINGS (для всех пользователей) ====================
function initApiKeySettings() {
    const cb = document.getElementById('smartModeToggle');
    if (cb) cb.checked = isSmartMode();
    const st = document.getElementById('smartModeStatus');
    if (st) st.textContent = isSmartMode() ? 'JEV выбирает модель ответа' : 'бесплатная модель';
    // состояние переключателя эмуляции личности
    updatePersonaModeUI();
}

window.saveLocalKey = function() {
    const input = document.getElementById('local-api-key');
    if (!input) return;
    
    const key = input.value.trim();
    const status = document.getElementById('key-status');
    
    if (!key) {
        // Очистка ключа
        localStorage.removeItem(STORAGE_KEYS.hydraKey);
        if (status) status.innerText = "ℹ️ Using free model";
        return;
    }
    
    if (key.startsWith('sk')) {
        localStorage.setItem(STORAGE_KEYS.hydraKey, key);
        if (status) status.innerText = "✅ Hydra key saved!";
    } else {
        if (status) status.innerText = "⚠️ Key should start with 'sk'";
    }
}


// Вспомогательная функция для красивого формата времени
function formatMessageTime(ts) {
    if (!ts) return '';
    const date = new Date(ts);
    const now = new Date();
    const isToday = date.getDate() === now.getDate() &&
        date.getMonth() === now.getMonth() &&
        date.getFullYear() === now.getFullYear();
    
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    
    if (isToday) {
        return `${hours}:${minutes}`;
    } else {
        const day = date.getDate().toString().padStart(2, '0');
        const month = (date.getMonth() + 1).toString().padStart(2, '0');
        return `${day}.${month} ${hours}:${minutes}`;
    }
}

// 1. Сохраняем время вместе с сообщением
function addToHistory(role, content, timestamp = Date.now(), audio = false) {
    const history = getChatHistory();
    history.push({ role, content, timestamp, audio: !!audio });
    saveChatHistory(history);
}

// 2. Загружаем историю с учетом времени
function loadChatHistory() {
    const history = getChatHistory();
    const chatArea = document.getElementById('chatArea');
    
    history.forEach(msg => {
        // Если старое сообщение без времени — ставим текущее, чтобы не было ошибки
        appendMessage(msg.role, msg.content, false, msg.timestamp || Date.now(), !!msg.audio);
    });
    
    // With no history, keep the welcome content at the top on small screens.
    if (chatArea && history.length) chatArea.scrollTop = chatArea.scrollHeight;
}

// 3. Отрисовываем сообщение со временем. audio=true → голосовое: свёрнутый значок с раскрываемым текстом.
function appendMessage(role, content, save = true, timestamp = Date.now(), audio = false) {
    const chatArea = document.getElementById('chatArea');
    if (!chatArea) return;

    // 🎯 История хранит ответ вместе со строкой-черновиком, поэтому разбираем её снова.
    const goalDraft = role === 'assistant' && typeof extractGoalStepDraft === 'function'
        ? extractGoalStepDraft(content)
        : { text: '', cleaned: content };
    
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${role}`;
    
    if (audio && role === 'user') {
        // Голосовое сообщение: по умолчанию только значок, текст раскрывается по клику
        msgDiv.classList.add('audio-msg');
        const bubble = document.createElement('div');
        bubble.className = 'audio-bubble';
        bubble.innerHTML = '<span class="audio-ic">🎙️</span>'
            + '<span class="audio-wave"><span></span><span></span><span></span><span></span></span>'
            + '<span class="audio-label">Голосовое сообщение</span>'
            + '<span class="audio-toggle">показать текст ▾</span>';
        bubble.onclick = function () { toggleAudioTranscript(this); };
        msgDiv.appendChild(bubble);
        const transcript = document.createElement('div');
        transcript.className = 'audio-transcript';
        transcript.textContent = content;
        msgDiv.appendChild(transcript);
    } else if (role === 'assistant') {
        msgDiv.innerHTML = formatMessageMarkdown(goalDraft.cleaned);
    } else {
        msgDiv.textContent = content;
    }
    
    // Добавляем метку времени
    const timeDiv = document.createElement('div');
    timeDiv.className = 'message-time';
    timeDiv.textContent = formatMessageTime(timestamp);
    msgDiv.appendChild(timeDiv);

    // Кнопка «Озвучить» для ответов бота (HeyGen Voice Turbo через /api/tts)
    if (role === 'assistant' && typeof window.addTTSButton === 'function') {
        window.addTTSButton(msgDiv, goalDraft.cleaned);
    }

    if (role === 'assistant' && goalDraft.text && typeof window.renderGoalStepDraftButton === 'function') {
        window.renderGoalStepDraftButton(msgDiv, goalDraft.text);
    }

    chatArea.appendChild(msgDiv);
    if ((role === 'user' || role === 'assistant') && typeof window.updateWelcomeScreen === 'function') window.updateWelcomeScreen();
    chatArea.scrollTop = chatArea.scrollHeight;
    
    if (save) {
        addToHistory(role, content, timestamp, audio);
    }
}

// Раскрытие/скрытие текста голосового сообщения
window.toggleAudioTranscript = function (bubble) {
    const msg = bubble.closest('.audio-msg');
    if (!msg) return;
    const tr = msg.querySelector('.audio-transcript');
    if (!tr) return;
    const open = tr.style.display === 'block';
    tr.style.display = open ? 'none' : 'block';
    const tog = bubble.querySelector('.audio-toggle');
    if (tog) tog.textContent = open ? 'показать текст ▾' : 'скрыть текст ▴';
};

// 4. Обновляем финализацию стриминга, чтобы там тоже появлялось время
function finalizeStreamingMessage(element, content) {
    if (!element) return;

    // 🎯 Черновик шага из чата: строка «➡️ Шаг: …» не показывается текстом,
    // вместо неё под ответом появляется кнопка. Ставит шаг только пользователь.
    const goalDraft = typeof extractGoalStepDraft === 'function'
        ? extractGoalStepDraft(content)
        : { text: '', cleaned: content };

    element.classList.remove('streaming');
    element.removeAttribute('id');
    element.innerHTML = formatMessageMarkdown(goalDraft.cleaned);
    
    const timestamp = Date.now();
    const timeDiv = document.createElement('div');
    timeDiv.className = 'message-time';
    timeDiv.textContent = formatMessageTime(timestamp);
    element.appendChild(timeDiv);

    // Кнопка «Озвучить» для ответа бота (HeyGen Voice Turbo через /api/tts)
    if (typeof window.addTTSButton === 'function') {
        window.addTTSButton(element, goalDraft.cleaned);
    }

    if (goalDraft.text && typeof window.renderGoalStepDraftButton === 'function') {
        window.renderGoalStepDraftButton(element, goalDraft.text);
    }

    // Спойлер с сырым ответом jev — только в DOM, история не меняется.
    if (typeof appendJevSpoiler === 'function') appendJevSpoiler(element);
    
    addToHistory('assistant', content, timestamp);
}

// ==================== DEBUG UTILITIES ====================
window.debugTwoStage = async function(message) {
    console.log('=== TWO-STAGE DEBUG ===');
    const history = getChatHistory();
    
    console.log('[Debug] Stage 1: Analyzing context...');
    const context = await findRelevantContext(message, history);
    console.log('[Debug] Context analysis result:', JSON.stringify(context, null, 2));
    
    console.log('[Debug] Stage 2: Would generate response with this context');
    return context;
};

window.debugMemory = function() {
    console.log('=== MEMORY DEBUG ===');
    console.log('Facts:', getFactsForPrompt());
    console.log('Traits:', getTraitsForPrompt());
    console.log('Timeline:', getTimelineForPrompt());
    console.log('Social:', getSocialForPrompt());
    console.log('Hypotheses:', getHypothesesForPrompt());
    console.log('Gaps:', getGapsForPrompt());
    console.log('Style:', localStorage.getItem(STORAGE_KEYS.style));
};

window.debugApiStatus = function() {
    console.log('=== API STATUS ===');
    console.log('Hydra key present:', hasValidHydraKey());
    console.log('Hydra key:', getHydraKey() ? '***' + getHydraKey().slice(-4) : 'none');
    console.log('isLocal:', isLocal);
    console.log('OpenRouter key (local):', localStorage.getItem('my_openrouter_key') ? 'present' : 'none');
};

// ==================== INITIALIZATION COMPLETE ====================
console.log('[ui.js] Loaded. Two-Stage Response Architecture with Hydra/OpenRouter support.');
console.log('[ui.js] Debug commands: debugTwoStage("message"), debugMemory(), debugApiStatus()');
