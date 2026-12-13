import { FilesetResolver, FaceLandmarker } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.8/vision_bundle.mjs";
import { scoreSession, CONFIG } from "./scoring.js";
import { loadFerModel, inferFrame, computeTensionProxy, isFerReady } from "./fer.js";

// ==========================================
// 1. API CONFIGURATION & AUTO-DISCOVERY
// ==========================================
// Gemini key lives server-side in the Edge Function — never in client code
const PROXY_URL = 'https://fkuiddwuwyqknvufyzyn.supabase.co/functions/v1/gemini-proxy';
let activeResolvedModel = null;
let availableGeminiModels = null;

const supabaseUrl = 'https://fkuiddwuwyqknvufyzyn.supabase.co';
const supabaseKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZrdWlkZHd1d3lxa252dWZ5enluIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc5OTI3ODQsImV4cCI6MjEwMzU2ODc4NH0.C9hWiaiCnZwQ71qAo3HLJR-ZV9PSf_UfKxBrZV-XsY8';
const supabase = window.supabase.createClient(supabaseUrl, supabaseKey);

let currentUser = null;
let intelligenceProfile = null;
const AI_DAILY_LIMIT = 15;
const GEMINI_MODEL_COOLDOWN_MS = 60 * 60 * 1000;
const GEMINI_REQUEST_TIMEOUT_MS = 25000;

function getTodayKey() {
    return new Date().toLocaleDateString('en-CA');
}

function getAiUsageKey() {
    const userKey = currentUser?.id || currentUser?.email || 'guest';
    return `novus-ai-usage-${userKey}`;
}

function getUserStorageKey(suffix) {
    const userKey = currentUser?.id || currentUser?.email || 'guest';
    return `novus-${suffix}-${userKey}`;
}

function getAiUsageState() {
    const today = getTodayKey();
    const saved = JSON.parse(localStorage.getItem(getAiUsageKey()) || '{}');
    if (saved.date !== today) return { date: today, count: 0 };
    return { date: today, count: Number(saved.count) || 0 };
}

function getNextAiResetText() {
    const tomorrow = new Date();
    tomorrow.setHours(24, 0, 0, 0);
    return tomorrow.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function ensureAiQuotaAvailable() {
    const usage = getAiUsageState();
    if (usage.count >= AI_DAILY_LIMIT) {
        throw new Error(`Daily AI limit reached (${AI_DAILY_LIMIT}/${AI_DAILY_LIMIT}). Your AI access refreshes tomorrow at ${getNextAiResetText()}.`);
    }
}

function recordAiUsage() {
    const usage = getAiUsageState();
    const updatedUsage = { date: usage.date, count: usage.count + 1 };
    localStorage.setItem(getAiUsageKey(), JSON.stringify(updatedUsage));
    updateAiUsageDisplay();
    return updatedUsage;
}

function updateAiUsageDisplay() {
    const usageText = document.getElementById('aiUsageText');
    if (!usageText) return;

    const usage = getAiUsageState();
    usageText.textContent = `AI usage today: ${usage.count}/${AI_DAILY_LIMIT}. Refreshes tomorrow at ${getNextAiResetText()}.`;
}

async function discoverGeminiModels() {
    if (availableGeminiModels) return availableGeminiModels;

    console.log("Auto-discovering supported Gemini models via proxy...");

        let listData;
        try {
            const listRes = await fetch(PROXY_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${supabaseKey}`,
                    'apikey': supabaseKey
                },
                body: JSON.stringify({ action: 'discover_models' })
            });
            listData = await listRes.json();
        } catch (err) {
            console.warn("Network/CORS error during model discovery:", err.message);
            listData = { error: true };
        }

    // If placeholder key is rejected, fall back to a known-good model list
    let modelNames;
    if (listData.error) {
        console.warn("Model list fetch failed, using default fallback order.");
        modelNames = [
            { name: "models/gemini-1.5-pro" },
            { name: "models/gemini-1.5-flash" },
            { name: "models/gemini-1.0-pro" },
        ];
    } else {
        modelNames = listData.models.filter(m => {
            const name = m.name.toLowerCase();
            const supportsTextGeneration = m.supportedGenerationMethods?.includes("generateContent");
            const isGeminiTextModel = name.includes("gemini") && !name.includes("live") &&
                !name.includes("tts") && !name.includes("image") &&
                !name.includes("veo") && !name.includes("embedding");
            return supportsTextGeneration && isGeminiTextModel;
        });
    }

    const modelScore = (model) => {
        const name = model.name.toLowerCase();
        if (name.includes("pro") && !name.includes("preview") && !name.includes("experimental")) return 0;
        if (name.includes("pro")) return 10;
        if (name.includes("experimental") || name.includes("preview")) return 90;
        if (name.includes("flash") && !name.includes("lite")) return 20;
        if (name.includes("lite")) return 30;
        return 50;
    };

    const cooldowns = getGeminiModelCooldowns();
    const now = Date.now();
    availableGeminiModels = modelNames
        .filter(model => !cooldowns[model.name] || cooldowns[model.name] <= now)
        .sort((a, b) => modelScore(a) - modelScore(b));

    if (availableGeminiModels.length === 0) {
        availableGeminiModels = modelNames.sort((a, b) => modelScore(a) - modelScore(b));
    }

    activeResolvedModel = availableGeminiModels[0].name;
    console.log("Gemini model fallback order:", availableGeminiModels.map(m => m.name));
    return availableGeminiModels;
}

function getGeminiModelCooldowns() {
    return JSON.parse(localStorage.getItem('novus-gemini-model-cooldowns') || '{}');
}

function markGeminiModelCoolingDown(modelName) {
    const cooldowns = getGeminiModelCooldowns();
    cooldowns[modelName] = Date.now() + GEMINI_MODEL_COOLDOWN_MS;
    localStorage.setItem('novus-gemini-model-cooldowns', JSON.stringify(cooldowns));
    availableGeminiModels = null;
}

function isQuotaError(result, response) {
    const message = result.error?.message || "";
    return response.status === 429 || message.toLowerCase().includes("quota") || message.toLowerCase().includes("rate limit");
}

function isRetryableModelError(result) {
    const message = (result.error?.message || "").toLowerCase();
    return message.includes("only supports interactions api") ||
        message.includes("not supported for generatecontent") ||
        message.includes("not found for api version") ||
        message.includes("no longer available") ||
        message.includes("please update your code to use");
}

function isLimitOrQuotaMessage(message) {
    const lowerMessage = String(message || "").toLowerCase();
    return lowerMessage.includes("quota") || lowerMessage.includes("rate-limit") || lowerMessage.includes("rate limit") || lowerMessage.includes("daily ai limit") || lowerMessage.includes("high demand") || lowerMessage.includes("overloaded") || lowerMessage.includes("unavailable");
}

function getOAFallbackQuestions(companyKey) {
    return [
        {
            topic: "Sliding Window",
            difficulty: "Medium",
            html: `<h3>Q1: Longest Stable Window</h3><p>You are given an array of integers and a value <strong>k</strong>. Find the length of the longest contiguous subarray where the difference between the maximum and minimum value is at most <strong>k</strong>.</p><h4>Constraints:</h4><ul><li>1 <= n <= 100000</li><li>0 <= arr[i] <= 1000000000</li><li>0 <= k <= 1000000000</li></ul><h4>Example:</h4><pre style="background:rgba(0,0,0,0.3); padding:10px; border-radius:6px; border: 1px solid rgba(255,255,255,0.1);">Input: arr = [8, 2, 4, 7], k = 4
Output: 2</pre>`
        },
        {
            topic: "Hashing",
            difficulty: "Medium",
            html: `<h3>Q2: Pair Sum Frequency</h3><p>Given an integer array and a target, return the number of unique index pairs whose values sum to the target.</p><h4>Constraints:</h4><ul><li>1 <= n <= 200000</li><li>-1000000000 <= arr[i] <= 1000000000</li></ul><h4>Example:</h4><pre style="background:rgba(0,0,0,0.3); padding:10px; border-radius:6px; border: 1px solid rgba(255,255,255,0.1);">Input: arr = [1, 5, 7, -1, 5], target = 6
Output: 3</pre>`
        },
        {
            topic: "Graphs",
            difficulty: "Medium-Hard",
            html: `<h3>Q3: Minimum Hops To Service</h3><p>You are given <strong>n</strong> services and directed dependencies. Return the minimum number of dependency hops from service <strong>0</strong> to service <strong>n-1</strong>, or -1 if unreachable.</p><h4>Constraints:</h4><ul><li>1 <= n <= 100000</li><li>0 <= edges.length <= 200000</li></ul><h4>Example:</h4><pre style="background:rgba(0,0,0,0.3); padding:10px; border-radius:6px; border: 1px solid rgba(255,255,255,0.1);">Input: n = 4, edges = [[0,1],[1,3],[0,2]]
Output: 2</pre>`
        }
    ];
}

function getOAFallbackContent(companyKey) {
    return getOAFallbackQuestions(companyKey)[0].html;
}

function getInterviewFallbackResponse(userInput) {
    if (questionCount >= QUESTIONS_PER_ROUND) {
        return `Thanks for your answer. Final feedback: you gave a clear response, but improve by adding specific metrics, tradeoffs, and a stronger conclusion. Review your answer to: "${userInput}" and rewrite it using a tighter structure.`;
    }

    return currentRound === "TECHNICAL"
        ? `Good. Now explain the time and space complexity of your approach, and describe one edge case your solution must handle.`
        : `Good. Now tell me about a time you handled disagreement in a team. Please answer using the STAR structure.`;
}

function getInterviewRubricFallback(userInput) {
    const words = countWords(userInput);
    const hasSpecifics = /\b(because|therefore|tradeoff|complexity|impact|metric|result|learned|tested|scaled)\b/i.test(userInput);
    const hasStructure = /\b(first|second|then|finally|situation|task|action|result)\b/i.test(userInput);
    return {
        correctness: clampScore(45 + Math.min(words, 120) * 0.25 + (hasSpecifics ? 15 : 0)),
        depth: clampScore(35 + Math.min(words, 140) * 0.22 + (hasSpecifics ? 18 : 0)),
        structure: clampScore(40 + Math.min(words, 100) * 0.18 + (hasStructure ? 22 : 0))
    };
}

function getCachedContent(cacheGroup, key) {
    const cache = JSON.parse(localStorage.getItem(getUserStorageKey(cacheGroup)) || '{}');
    return cache[key] || null;
}

function setCachedContent(cacheGroup, key, content) {
    const cache = JSON.parse(localStorage.getItem(getUserStorageKey(cacheGroup)) || '{}');
    cache[key] = { content, savedAt: new Date().toISOString() };
    localStorage.setItem(getUserStorageKey(cacheGroup), JSON.stringify(cache));
}

function withCachedBadge(cachedItem, content) {
    const savedAt = new Date(cachedItem.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    return `<p style="color: var(--success); font-weight: 800; margin-bottom: 1rem;">Loaded instantly from cache. Generated on ${savedAt}.</p>${content}`;
}

// Unified Gemini function — all calls go through the Edge Function proxy.
// The proxy holds the API key; the client never sees it.
async function callGeminiDynamic(promptText) {
    const models = await discoverGeminiModels();

    ensureAiQuotaAvailable();

    let lastError = null;
    for (const model of models) {
        activeResolvedModel = model.name;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), GEMINI_REQUEST_TIMEOUT_MS);

        let response;
        let result;
        try {
            response = await fetch(PROXY_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                headers: { 
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${supabaseKey}`,
                    'apikey': supabaseKey
                },
                signal: controller.signal,
                body: JSON.stringify({
                    action: 'gemini',
                    payload: { model: activeResolvedModel, prompt: promptText }
                })
            });
            result = await response.json();
        } catch (error) {
            clearTimeout(timeoutId);
            lastError = error.name === 'AbortError'
                ? `Timed out while waiting for ${activeResolvedModel}`
                : error.message;
            markGeminiModelCoolingDown(activeResolvedModel);
            continue;
        } finally {
            clearTimeout(timeoutId);
        }

        if (response.ok && result.candidates?.[0]?.content?.parts?.[0]?.text) {
            recordAiUsage();
            return result.candidates[0].content.parts[0].text;
        }

        lastError = result.error?.message || `HTTP ${response.status}`;
        if (!isQuotaError(result, response) && !isRetryableModelError(result)) throw new Error(lastError);
        markGeminiModelCoolingDown(activeResolvedModel);
        console.warn(`Gemini model unavailable on ${activeResolvedModel}. Trying next model...`);
    }

    throw new Error(`All available Gemini models are currently rate-limited or quota-blocked. Last error: ${lastError}`);
}

window.navigateTo = function(viewId) {
    document.querySelectorAll('.view, .dashboard-view').forEach(el => el.classList.remove('active-view'));
    document.getElementById(viewId).classList.add('active-view');
    window.scrollTo(0,0);
    updateAiUsageDisplay();

    // Refresh CodeMirror layout if showing IDE
    if (viewId === 'view-oa' && window.cmEditor) {
        setTimeout(() => window.cmEditor.refresh(), 10);
    }

    // Silence AI and Mic if navigating away
    window.speechSynthesis.cancel();
    if (typeof recognition !== 'undefined' && recognition && isRecordingAnswer) {
        try { recognition.stop(); } catch(e) {}
        isRecordingAnswer = false;
    }

    if (viewId !== 'view-interview' && document.getElementById('webcam').srcObject) {
        document.getElementById('webcam').srcObject.getTracks().forEach(track => track.stop());
        document.getElementById('webcam').srcObject = null;
    }
};

window.handleLogin = async function() {
    const emailInput = document.getElementById('authEmail').value.trim();
    const passwordInput = document.getElementById('authPassword').value;
    const creating = window.authMode === 'create';
    const btn = document.getElementById('loginBtn');
    const errBox = document.getElementById('authError');
    const idleLabel = creating ? "Create account" : "Sign in";
    const showError = (msg) => { errBox.textContent = msg; };
    showError("");

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailInput)) { showError("Enter a valid email address."); return; }
    if (!passwordInput) { showError("Enter your password."); return; }
    if (creating) {
        if (passwordInput.length < 8) { showError("Your password needs at least 8 characters."); return; }
        if (passwordInput !== document.getElementById('authConfirm').value) { showError("The two passwords do not match."); return; }
    }

    btn.textContent = creating ? "Creating your account..." : "Signing in..."; btn.disabled = true;
    try {
        let data, error;
        if (creating) {
            ({ data, error } = await supabase.auth.signUp({ email: emailInput, password: passwordInput }));
            if (!error && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
                error = { message: "User already registered" };
            }
            if (error && /already registered/i.test(error.message)) {
                window.setAuthMode('signin');
                showError("An account with this email already exists. Sign in with your password instead.");
                return;
            }
            if (error) throw error;
            if (!data.session) {
                window.setAuthMode('signin');
                showError("Account created. Check your email to confirm it, then sign in.");
                return;
            }
        } else {
            ({ data, error } = await supabase.auth.signInWithPassword({ email: emailInput, password: passwordInput }));
            if (error) {
                if (/invalid login credentials/i.test(error.message)) throw new Error("Wrong email or password. If you have no account yet, choose Create account.");
                if (/email not confirmed/i.test(error.message)) throw new Error("Confirm your email first. Check your inbox for the link.");
                throw error;
            }
        }
        currentUser = data.user;
        document.getElementById('workspaceTitle').textContent = `Hi, ${currentUser.email.split('@')[0]}`;

        updateAiUsageDisplay();
        await refreshDashboardProfile();
        loadLibrary();
        navigateTo('view-dashboard');
    } catch (err) {
        showError(err.message);
    } finally {
        btn.textContent = idleLabel; btn.disabled = false;
    }
};

window.handleLogout = async function() {
    try { await supabase.auth.signOut(); } catch (e) {}
    currentUser = null;
    document.getElementById('authPassword').value = "";
    document.getElementById('authError').textContent = "";
    navigateTo('view-login');
};

// ==========================================
// 1.5. DASHBOARD & COACHING ENGINE
// ==========================================
let growthChartInstance = null;

const toNum = (v) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

function setStat(id, value, digits = 0) {
    const el = document.getElementById(id);
    if (!el) return;
    const n = toNum(value);
    el.textContent = n == null ? "—" : (digits ? n.toFixed(digits) : String(Math.round(n)));
}

function setHeroMode(firstRun) {
    document.getElementById('heroNextTitle').textContent = firstRun ? 'Start here' : 'Your next steps';
    document.getElementById('heroLede').textContent = firstRun
        ? 'Welcome to FullLoop. Do these three things and your dashboard fills in with real scores.'
        : 'Your scores come from your mock interviews and coding tests. Finish one and these fill in.';
    if (!firstRun) return;
    const btn = (label, call) => `<button type="button" class="step-btn" data-call="${call}">${label}</button>`;
    document.getElementById('coachingList').innerHTML = [
        `<strong>1. Take a coding test.</strong> About 15 minutes, graded against hidden test cases. ${btn('Start a test', 'practice:')}`,
        `<strong>2. Do a mock interview.</strong> One conversation with follow-up questions, scored on thinking, communication and composure. ${btn('Start an interview', 'interview:')}`,
        `<strong>3. Read one lesson.</strong> Ask for any topic you want to understand better. ${btn('Open a lesson', 'lesson:Big O notation explained for interviews')}`
    ].map(x => `<li>${x}</li>`).join('');
}

function resetDashboardUI() {
    ['dashReadiness', 'dashOA', 'dashTech', 'dashComm', 'dashConf'].forEach(id => setStat(id, null));
    document.getElementById('dashStrongTopics').innerHTML = '<span class="muted-note">Finish a session to see this</span>';
    document.getElementById('dashWeakTopics').innerHTML = '<span class="muted-note">Finish a session to see this</span>';
    setHeroMode(true);
    if (growthChartInstance) { growthChartInstance.destroy(); growthChartInstance = null; }
    renderHistoryTable([]);
}

function localDayKey(d = new Date()) {
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
}

function markDailySolved(id) {
    try { localStorage.setItem('fl-daily-done', `${localDayKey()}:${id}`); } catch {}
    loadStreakAndDaily().catch(() => {});
}

function isDailySolved(id) {
    try { return localStorage.getItem('fl-daily-done') === `${localDayKey()}:${id}`; } catch { return false; }
}

async function loadStreakAndDaily() {
    const since = new Date(Date.now() - 120 * 86400000).toISOString();
    const { data: rows } = await supabase.from('sessions').select('created_at').gte('created_at', since).order('created_at', { ascending: false }).limit(500);
    const days = new Set((rows || []).map(r => localDayKey(new Date(r.created_at))));
    const practicedToday = days.has(localDayKey());
    const cursor = new Date();
    if (!practicedToday) cursor.setDate(cursor.getDate() - 1);
    let streak = 0;
    while (days.has(localDayKey(cursor))) { streak++; cursor.setDate(cursor.getDate() - 1); }

    document.getElementById('streakCount').textContent = String(streak);
    document.getElementById('streakLabel').textContent = streak === 1 ? 'day streak' : 'day streak';
    document.getElementById('streakNote').textContent = practicedToday
        ? 'You practiced today. Come back tomorrow to keep it going.'
        : (streak > 0 ? `Practice today to keep your ${streak}-day streak.` : 'Do one mock interview or coding test today to start a streak.');

    const { data: qs } = await supabase.from('questions').select('id, topic, difficulty, title').order('id');
    const card = document.getElementById('dailyCard');
    if (!qs || qs.length === 0) { card.hidden = true; return; }
    card.hidden = false;
    const now = new Date();
    const dayNumber = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
    const q = qs[dayNumber % qs.length];
    document.getElementById('dailyTitle').textContent = q.title;
    document.getElementById('dailyMeta').textContent = `${q.topic} · ${String(q.difficulty || '').replace(/^./, c => c.toUpperCase())}`;
    const btn = document.getElementById('dailyBtn');
    const solved = isDailySolved(q.id);
    btn.textContent = solved ? 'Solved today' : 'Solve it';
    btn.disabled = solved;
    btn.onclick = () => launchOA('standard', undefined, String(q.id));
}

async function refreshDashboardProfile() {
    loadStreakAndDaily().catch(() => {});
    intelligenceProfile = await fetchIntelligenceProfile();
    if (!intelligenceProfile) { resetDashboardUI(); return; }

    setHeroMode(false);
    const p = intelligenceProfile;
    const avgTech = toNum(p.avg_technical);
    const avgComm = toNum(p.avg_communication);
    const avgConf = toNum(p.avg_confidence);

    setStat('dashReadiness', p.overall_readiness);
    setStat('dashOA', p.avg_oa_score);
    setStat('dashTech', avgTech);
    setStat('dashComm', avgComm);
    setStat('dashConf', avgConf, 1);

    const pill = (t, cls) => `<span class="topic-pill ${cls}">${escapeHtml(t.topic)}</span>`;
    const strongBox = document.getElementById('dashStrongTopics');
    const weakBox = document.getElementById('dashWeakTopics');
    strongBox.innerHTML = p.strong_topics.length ? p.strong_topics.map(t => pill(t, 'strong')).join('') : '<span class="muted-note">No topic at 70 or above yet</span>';
    weakBox.innerHTML = p.weak_topics.length ? p.weak_topics.map(t => pill(t, 'weak')).join('') : '<span class="muted-note">No topic below 70 yet</span>';

    const topicScore = (t) => `${Math.round(Number(t.score))}/100`;
    const recs = [];
    const act = (label, call) => `<button type="button" class="step-btn" data-call="${call}">${label}</button>`;
    if (p.weak_topics.length > 0) {
        const t = p.weak_topics[0];
        recs.push(`<strong>${escapeHtml(t.topic)}</strong> is your weakest topic, averaging ${topicScore(t)} across your sessions. Read a lesson, then practice it. ${act('Read lesson', `lesson:${t.topic}`)} ${act('Practice now', `practice:${t.topic}`)}`);
    }
    if (avgComm != null && avgComm < 70) {
        recs.push(`Your communication average is ${Math.round(avgComm)}/100. It combines how clearly you structure answers, filler words, pace and answer length. ${act('Read lesson', 'lesson:How to structure and explain your thinking in a coding interview')}`);
    }
    if (avgTech != null && avgTech < 70) {
        recs.push(`Your technical average is ${Math.round(avgTech)}/100 in mock interviews. ${act('Take a coding test', 'practice:')}`);
    }
    if (avgConf != null && avgConf < 3.5) {
        recs.push(`Your estimated confidence is ${avgConf.toFixed(1)}/5, based on hesitations, pauses and filler words. It usually rises with repetition. ${act('Start a mock interview', 'interview:')}`);
    }
    if (p.confidence_trend && p.confidence_trend !== 'Stable' && p.session_count > 1) {
        recs.push(`Your estimated confidence is ${escapeHtml(p.confidence_trend.toLowerCase())} across your recent mock interviews.`);
    }
    if (p.session_count === 0) {
        recs.push(`You have no mock interviews yet. One interview gives you communication, composure and confidence scores. ${act('Start a mock interview', 'interview:')}`);
    }
    if (recs.length === 0) recs.push(`Nothing is flagged. Try a coding test on a new topic to keep widening your range. ${act('Take a coding test', 'practice:')}`);
    document.getElementById('coachingList').innerHTML = recs.map(r => `<li>${r}</li>`).join('');

    const interviews = (Array.isArray(p.history_trend) ? p.history_trend : []).map(t => ({ ...t, type: 'interview' }));
    const oas = (Array.isArray(p.oa_trend) ? p.oa_trend : []).map(t => ({ ...t, type: 'oa' }));
    const trend = [...interviews, ...oas].sort((x, y) => new Date(x.date) - new Date(y.date));
    if (growthChartInstance) { growthChartInstance.destroy(); growthChartInstance = null; }
    if (trend.length > 0) {
        const labels = trend.map((t, i) => {
            const d = new Date(t.date);
            return Number.isNaN(d.getTime()) ? `S${i + 1}` : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
        });
        const col = (key, type, mul = 1) => trend.map(t => {
            if (type && t.type !== type) return null;
            const n = toNum(t[key]);
            return n == null ? null : n * mul;
        });
        const ctx = document.getElementById('growthChart').getContext('2d');
        growthChartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels,
                datasets: [
                    { label: 'Interview overall', data: col('overall', 'interview'), borderColor: '#3E6BF2', backgroundColor: '#3E6BF2', tension: 0.3, borderWidth: 3, spanGaps: true, pointRadius: 5 },
                    { label: 'Coding tests', data: col('overall', 'oa'), borderColor: '#E8527F', backgroundColor: '#E8527F', tension: 0.3, borderWidth: 3, spanGaps: true, pointRadius: 5 },
                    { label: 'Technical', data: col('technical', 'interview'), borderColor: '#7B67E8', tension: 0.3, borderDash: [5, 5], spanGaps: true, hidden: true },
                    { label: 'Communication', data: col('communication', 'interview'), borderColor: '#2DB874', tension: 0.3, borderDash: [3, 3], spanGaps: true, hidden: true },
                    { label: 'Composure', data: col('composure', 'interview'), borderColor: '#E7B416', tension: 0.3, borderDash: [3, 3], spanGaps: true, hidden: true },
                    { label: 'Confidence (x20)', data: col('confidence', 'interview', 20), borderColor: '#9AA4B5', tension: 0.3, borderDash: [2, 2], spanGaps: true, hidden: true }
                ]
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                scales: {
                    y: { min: 0, max: 100, grid: { color: 'rgba(27,35,51,0.07)' } },
                    x: { grid: { display: false } }
                },
                plugins: { legend: { position: 'bottom', labels: { color: '#5B6678', usePointStyle: true, boxWidth: 8 } } }
            }
        });
    }

    renderHistoryTable(trend);
}

function renderHistoryTable(trends) {
    const emptyState = document.getElementById('historyEmptyState');
    const table = document.getElementById('historyTable');
    const tbody = document.getElementById('historyTableBody');
    
    if (!Array.isArray(trends) || trends.length === 0) {
        emptyState.style.display = 'block';
        table.style.display = 'none';
        return;
    }
    
    emptyState.style.display = 'none';
    table.style.display = 'table';
    
    const recent = [...trends].reverse().slice(0, 10);
    tbody.innerHTML = recent.map(t => `
        <tr ${t.type === 'oa' ? '' : `onclick="loadHistoricalSession('${escapeHtml(t.id)}')"`}>
            <td class="date-cell">${new Date(t.date).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}${t.type === 'oa' ? ' · Coding test' : ''}</td>
            <td class="score-cell" style="color: var(--primary);">${formatScore(t.overall)}</td>
            <td class="score-cell">${formatScore(t.technical)}</td>
            <td class="score-cell">${formatScore(t.communication)}</td>
            <td class="score-cell">${formatScore(t.composure)}</td>
        </tr>
    `).join('');
}

let isFetchingHistory = false;
window.loadHistoricalSession = async function(id) {
    if (isFetchingHistory) return;
    isFetchingHistory = true;
    const loader = document.getElementById('historyLoadingState');
    loader.style.display = 'flex';
    
    try {
        const { data, error } = await supabase.from('sessions').select('*').eq('id', id).single();
        if (error) throw error;
        
        const scored = scoreSession(data.answers || [], data.role || 'default');
        
        interviewSession = {
            role: data.role || 'default',
            roleLabel: Object.values(ROLE_OPTIONS).find(r => r.scoringRole === data.role)?.label || "Past session",
            answers: data.answers || [],
            latestScore: {
                overall: data.overall_score,
                composites: data.composites || scored.composites,
                topicScores: data.topic_scores || scored.topicScores,
                perAnswer: scored.perAnswer,
                weakestTopic: scored.weakestTopic
            }
        };
        
        await renderInterviewReport(true);
    } catch (err) {
        console.error("Failed to load historical session:", err);
        alert("Could not load historical session.");
    } finally {
        isFetchingHistory = false;
        loader.style.display = 'none';
    }
};

// ==========================================
// 2. DYNAMIC TEXTBOOK GENERATOR
// ==========================================
function renderLessonModal(result) {
    const body = document.getElementById('modalBody');
    const html = window.marked ? window.marked.parse(result.body) : `<pre>${escapeHtml(result.body)}</pre>`;
    const safe = window.DOMPurify ? window.DOMPurify.sanitize(html) : escapeHtml(result.body);
    const links = (Array.isArray(result.sources) ? result.sources : [])
        .filter(x => /^https:\/\//.test(x.url))
        .map(x => `<li><a href="${escapeHtml(x.url)}" target="_blank" rel="noopener">${escapeHtml(x.title)}</a></li>`).join('');
    body.innerHTML = `<h1 class="lesson-title">${escapeHtml(result.title)}</h1>${result.saved === true ? '<p class="lesson-saved">Saved to your library</p>' : (result.saved === false ? `<p class="lesson-saved warn">Not saved: ${escapeHtml(result.saveError || 'database setup missing')}</p>` : '')}${safe}${links ? `<h2>Go deeper</h2><ul class="lesson-links">${links}</ul>` : ''}`;
}

async function loadLibrary() {
    const box = document.getElementById('myLessons');
    if (!box) return;
    const { data, error } = await supabase.from('user_lessons').select('key, saved_at, lessons(title)').order('saved_at', { ascending: false }).limit(40);
    if (error) {
        box.innerHTML = `<span class="muted-note">Could not load your library: ${escapeHtml(error.message)}</span>`;
        return;
    }
    if (!data || data.length === 0) {
        box.innerHTML = '<span class="muted-note">Lessons you open are saved here automatically.</span>';
        return;
    }
    box.innerHTML = data.map(r => `<span class="chip saved"><button type="button" class="chip-open" data-key="${escapeHtml(r.key)}">${escapeHtml(r.lessons?.title || r.key)}</button><button type="button" class="chip-x" data-remove="${escapeHtml(r.key)}" aria-label="Remove from library">&times;</button></span>`).join('');
}

document.getElementById('myLessons')?.addEventListener('click', async (e) => {
    const open = e.target.closest('[data-key]');
    const remove = e.target.closest('[data-remove]');
    if (open) {
        const modal = document.getElementById('prepModal');
        modal.classList.add('active');
        document.getElementById('modalBody').innerHTML = '<div class="lesson-loading"><div class="loader-ring"></div></div>';
        const { data, error } = await supabase.from('lessons').select('title, body, sources').eq('key', open.dataset.key).maybeSingle();
        if (error || !data) { document.getElementById('modalBody').innerHTML = '<h3 class="lesson-error">Could not open this lesson</h3>'; return; }
        renderLessonModal({ ...data, saved: true });
    } else if (remove) {
        await supabase.from('user_lessons').delete().eq('key', remove.dataset.remove);
        loadLibrary();
    }
});

window.askLesson = async function(topicArg) {
    const input = document.getElementById('lessonInput');
    const topic = String(topicArg ?? input?.value ?? '').trim();
    if (topic.length < 3) { input?.focus(); return; }
    if (input) input.value = topic;

    const modal = document.getElementById('prepModal');
    const body = document.getElementById('modalBody');
    modal.classList.add('active');
    body.innerHTML = `<div class="lesson-loading"><div class="loader-ring"></div><h2>Preparing your lesson on ${escapeHtml(topic)}</h2><p>New topics take about 20 seconds because we read a trusted source first. Topics someone has already asked for open instantly.</p></div>`;

    try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) throw new Error("Please sign in again.");
        const response = await fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${supabaseKey}`, 'apikey': supabaseKey },
            body: JSON.stringify({ action: 'lesson', userToken: session.access_token, payload: { topic, geminiModel: typeof activeResolvedModel !== 'undefined' ? activeResolvedModel : null } })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
        renderLessonModal(result);
        loadLibrary();
    } catch (err) {
        body.innerHTML = `<h3 class="lesson-error">Could not load this lesson</h3><p>${escapeHtml(err.message)}</p>`;
    }
};

window.closePrepModal = function() {
    document.getElementById('prepModal').classList.remove('active');
};

// ==========================================
// 3. DYNAMIC OA GENERATOR
// ==========================================
window.oaQuestionsList = [];
window.currentOAIndex = 0;
let isGeneratingNextOA = false;
let currentCompanyKey = "standard";
window.oaTimerInterval = null;
let oaTimeRemaining = 90 * 60; // 90 minutes

function startOATimer() {
    if (window.oaTimerInterval) clearInterval(window.oaTimerInterval);
    oaTimeRemaining = 90 * 60;
    updateOATimerDisplay();
    window.oaTimerInterval = setInterval(() => {
        oaTimeRemaining--;
        if (oaTimeRemaining <= 0) {
            clearInterval(window.oaTimerInterval);
            oaTimeRemaining = 0;
        }
        updateOATimerDisplay();
    }, 1000);
}

function updateOATimerDisplay() {
    const timerElement = document.getElementById('oaTimer');
    if (!timerElement) return;
    const m = Math.floor(oaTimeRemaining / 60).toString().padStart(2, '0');
    const s = (oaTimeRemaining % 60).toString().padStart(2, '0');
    timerElement.textContent = `${m}:${s}`;
}

window.moveOAQuestion = async function(direction) {
    if (!window.oaQuestionsList || window.oaQuestionsList.length === 0) return;
    
    const newIndex = window.currentOAIndex + direction;
    
    if (newIndex < 0) return;
    
    if (newIndex >= window.oaQuestionsList.length) {
        // Generate the next question dynamically on demand
        if (isGeneratingNextOA) return;
        isGeneratingNextOA = true;
        const problemText = document.getElementById('oaProblemText');
        const terminal = document.getElementById('terminalLog');
        
        const originalHtml = problemText.innerHTML;
        problemText.innerHTML = `<span style="color: var(--warning);">Generating next problem on the fly. Please wait...</span>`;
        
        const oaTopics = ["Arrays", "Strings", "Hashing", "Trees", "Graphs", "Dynamic Programming", "Greedy", "Binary Search", "Sliding Window"];
        const nextTopic = oaTopics[Math.floor(Math.random() * oaTopics.length)];

        // Try a real, verified question first — same as the initial launch.
        const seeded = await fetchSeededQuestion(nextTopic);
        if (seeded) {
            window.oaQuestionsList.push({
                html: `<h3>${seeded.title}</h3><p>${seeded.prompt}</p>`,
                seededData: seeded,
            });
            window.currentOAIndex = newIndex;
            window.currentOAQuestionData = seeded;
            problemText.innerHTML = window.oaQuestionsList[window.currentOAIndex].html;
            terminal.innerHTML = `<span style="color: var(--success);">[System] Problem loaded. Your code runs against hidden test cases.</span>`;
            if (window.changeOALanguage) window.changeOALanguage(); // resets the editor to a clean template
            setCachedContent('oa-cache', currentCompanyKey, { list: window.oaQuestionsList });
            isGeneratingNextOA = false;
            return;
        }

        window.currentOAQuestionData = null;
        console.warn(`No seeded question for topic "${nextTopic}" — falling back to unscored AI-generated practice problem.`);

        const prompt = `You are a technical interviewer. Generate a completely original Data Structures and Algorithms coding problem focusing specifically on the topic of ${nextTopic}. Format the output EXACTLY like this in plain HTML (no markdown code blocks): <h3>[Problem Title]</h3><p>[Detailed description]</p><h4>Constraints:</h4><ul><li>[Constraint 1]</li></ul><h4>Example:</h4><pre style="background:rgba(0,0,0,0.3); padding:10px; border-radius:6px; border: 1px solid rgba(255,255,255,0.1);">Input: ... Output: ...</pre>`;
        
        try {
            const generatedText = await callGeminiDynamic(prompt);
            window.oaQuestionsList.push({ html: generatedText, seededData: null });
            window.currentOAIndex = newIndex;
            problemText.innerHTML = window.oaQuestionsList[window.currentOAIndex].html;
            terminal.innerHTML = `<span style="color: var(--success);">[System] Next problem generated.</span>`;
            if (window.changeOALanguage) window.changeOALanguage(); // resets the editor to a clean template
            
            setCachedContent('oa-cache', currentCompanyKey, { list: window.oaQuestionsList });
        } catch (err) {
            problemText.innerHTML = originalHtml + `<br><br><span style="color: var(--danger);">Failed to generate next question.</span>`;
        } finally {
            isGeneratingNextOA = false;
        }
        return;
    }
    
    window.currentOAIndex = newIndex;
    const problemText = document.getElementById('oaProblemText');
    const terminal = document.getElementById('terminalLog');
    if (problemText && window.oaQuestionsList[window.currentOAIndex]) {
        problemText.innerHTML = window.oaQuestionsList[window.currentOAIndex].html || window.oaQuestionsList[window.currentOAIndex];
        window.currentOAQuestionData = window.oaQuestionsList[window.currentOAIndex].seededData || null;
        if (window.changeOALanguage) window.changeOALanguage(); // resets the editor to a clean template
        if (terminal) terminal.innerHTML = `<span style="color: var(--success);">[System] Question loaded.</span>`;
    }
};

// Note: real code execution now goes through Wandbox directly from the
// browser (see executeViaWandbox() below) — replacing the dead public
// Piston API. No proxy, no API key, no signup required.

window.currentOAQuestionData = null; // set when a real seeded question is loaded

let seededTopicsCache = null;

async function getSeededTopics() {
    if (seededTopicsCache) return seededTopicsCache;
    const { data } = await supabase.from("questions").select("topic");
    const topics = [...new Set((data || []).map(r => r.topic).filter(Boolean))];
    if (topics.length) seededTopicsCache = topics;
    return topics;
}

function getSeenQuestionIds() {
    try { return JSON.parse(localStorage.getItem('fl-seen-questions') || '[]'); } catch { return []; }
}

function rememberQuestion(id) {
    try {
        const seen = getSeenQuestionIds().filter(x => x !== id);
        seen.push(id);
        localStorage.setItem('fl-seen-questions', JSON.stringify(seen.slice(-200)));
    } catch {}
}

async function fetchSeededQuestionById(id) {
    const { data, error } = await supabase
        .from("questions")
        .select("id, topic, difficulty, title, prompt, test_cases")
        .eq("id", id)
        .maybeSingle();
    if (error || !data) return null;
    return data;
}

async function fetchSeededQuestion(topic) {
    const { data, error } = await supabase
        .from("questions")
        .select("id, topic, difficulty, title, prompt, test_cases")
        .eq("topic", topic);

    if (error || !data || data.length === 0) return null;
    const seen = new Set(getSeenQuestionIds());
    const fresh = data.filter(q => !seen.has(q.id));
    const pool = fresh.length ? fresh : data;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    rememberQuestion(pick.id);
    return pick;
}

window.launchOA = async function(companyKey, forcedTopic, forcedQuestionId) {
    navigateTo('view-oa');
    resolveWandboxCompilers().catch(() => {});
    document.getElementById('oaTimer').textContent = "--:--"; // Wait for generation to finish
    currentCompanyKey = companyKey;
    
    // Set to true only for local testing — forces every launch onto a
    // topic that has seeded questions, so real grading always triggers.
    const TESTING_FORCE_ARRAYS = false;

    const seededTopics = await getSeededTopics();
    const oaTopics = seededTopics.length ? seededTopics : ["Arrays", "Strings", "Hashing", "Trees", "Graphs", "Dynamic Programming", "Greedy", "Binary Search", "Sliding Window"];
    currentOATopic = forcedTopic && oaTopics.includes(forcedTopic)
        ? forcedTopic
        : (TESTING_FORCE_ARRAYS ? "Arrays" : oaTopics[Math.floor(Math.random() * oaTopics.length)]);

    const terminal = document.getElementById('terminalLog');
    const problemText = document.getElementById('oaProblemText');

    document.getElementById('oaTitle').textContent = "Preparing your coding test...";

    // Try a real, verified, gradeable question first (only covers topics
    // that have been seeded — currently just Arrays). If found, this is
    // the ONLY path that produces a real score in finishOA.
    let seeded = forcedQuestionId ? await fetchSeededQuestionById(forcedQuestionId) : null;
    if (seeded) currentOATopic = seeded.topic;
    else seeded = await fetchSeededQuestion(currentOATopic);
    window.currentDailyId = forcedQuestionId && seeded ? String(seeded.id) : null;
    if (seeded) {
        window.currentOAQuestionData = seeded;
        document.getElementById('oaTitle').textContent = "Coding test";
        window.oaQuestionsList = [{ html: `<h3>${seeded.title}</h3><p>${seeded.prompt}</p>`, seededData: seeded }];
        window.currentOAIndex = 0;
        problemText.innerHTML = window.oaQuestionsList[0].html;
        terminal.innerHTML = `<span style="color: var(--success);">[System] Problem loaded. Your code runs against hidden test cases.</span>`;
        startOATimer();
        return;
    }

    // No seeded question for this topic yet — fall back to the existing
    // live-generation path. NOTE: finishOA cannot grade these for real
    // (no stored test cases), so this remains practice-only/unscored.
    window.currentOAQuestionData = null;
    console.warn(`No seeded question for topic "${currentOATopic}" — falling back to unscored AI-generated practice problem.`);

    const cachedProblem = getCachedContent('oa-cache', companyKey);
    if (cachedProblem) {
        document.getElementById('oaTitle').textContent = "Coding test";
        if (cachedProblem.content && cachedProblem.content.list) {
            window.oaQuestionsList = cachedProblem.content.list;
            window.currentOAIndex = 0;
            window.currentOAQuestionData = window.oaQuestionsList[0].seededData || null;
            problemText.innerHTML = withCachedBadge(cachedProblem, window.oaQuestionsList[0].html);
        } else if (cachedProblem.content) {
            window.oaQuestionsList = [{ html: cachedProblem.content, seededData: null }];
            window.currentOAIndex = 0;
            problemText.innerHTML = withCachedBadge(cachedProblem, cachedProblem.content);
        }
        terminal.innerHTML = `<span style="color: var(--success);">[System] Cached assessment loaded instantly. Compiler is ready.</span>`;
        startOATimer(); // Start timer instantly since it loaded from cache
        return;
    }

    problemText.innerHTML = `<span style="color: var(--warning);">Requesting new encrypted problem from core AI...</span>`;
    terminal.innerHTML = `<span style="color: var(--text-muted);">// Awaiting dynamic constraints...</span>`;

    const prompt = `You are a technical interviewer. Generate a completely original Data Structures and Algorithms coding problem focusing specifically on the topic of ${currentOATopic}. Format the output EXACTLY like this in plain HTML (no markdown code blocks): <h3>[Problem Title]</h3><p>[Detailed description]</p><h4>Constraints:</h4><ul><li>[Constraint 1]</li></ul><h4>Example:</h4><pre style="background:rgba(0,0,0,0.3); padding:10px; border-radius:6px; border: 1px solid rgba(255,255,255,0.1);">Input: ... Output: ...</pre>`;

    try {
        // Using the unified Auto-Discovery function
        const generatedText = await callGeminiDynamic(prompt);
        document.getElementById('oaTitle').textContent = "Coding test";
        
        window.oaQuestionsList = [{ html: generatedText, seededData: null }];
        window.currentOAIndex = 0;
        setCachedContent('oa-cache', companyKey, { list: window.oaQuestionsList });
        
        problemText.innerHTML = window.oaQuestionsList[0].html;
        terminal.innerHTML = `<span style="color: var(--success);">[System] Unique problem generated successfully. Awaiting execution payload.</span>`;
        startOATimer(); // Start timer now that the dynamic problem is loaded
    } catch (err) {
        if (isLimitOrQuotaMessage(err.message)) {
            document.getElementById('oaTitle').textContent = "Coding test";
            window.oaQuestionsList = getOAFallbackQuestions(companyKey);
            window.currentOAIndex = 0;
            problemText.innerHTML = window.oaQuestionsList[0].html;
            terminal.innerHTML = `<span style="color: var(--warning);">[System] AI quota is temporarily unavailable. Loaded built-in practice problem instead.</span>`;
            startOATimer(); // Start timer for fallback practice problem
        } else {
            problemText.innerHTML = `<span style="color: var(--danger); font-weight: bold;">API REJECTED REQUEST:</span><br><br><span style="color: var(--warning);">${err.message}</span>`;
        }
    }
};

// ==========================================
// 4. MULTI-LANGUAGE COMPILER
// ==========================================
let currentOALanguage = "python";
let currentOATopic = "Algorithms";

const OA_LANGS = {
    python: { label: "Python 3", wbLanguage: "Python", wbName: /^cpython-3/, mode: "python",
        template: 'import sys\n\n\ndef solve(lines):\n    return ""\n\n\nif __name__ == "__main__":\n    lines = sys.stdin.read().split("\\n")\n    print(solve(lines))\n' },
    javascript: { label: "JavaScript (Node.js)", wbLanguage: "JavaScript", wbName: /^nodejs-/, mode: "javascript",
        template: 'const lines = require("fs").readFileSync(0, "utf8").split("\\n");\n\nfunction solve(lines) {\n    return "";\n}\n\nconsole.log(solve(lines));\n' },
    java: { label: "Java", wbLanguage: "Java", wbName: /^openjdk-/, mode: "text/x-java",
        template: 'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        Scanner sc = new Scanner(System.in);\n        System.out.println("");\n    }\n}\n' },
    cpp: { label: "C++", wbLanguage: "C++", wbName: /^gcc-\d[\d.]*$/, mode: "text/x-c++src",
        template: '#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    cout << "" << endl;\n    return 0;\n}\n' },
    c: { label: "C", wbLanguage: "C", wbName: /^gcc-[\d.]+-c$/, mode: "text/x-csrc",
        template: '#include <stdio.h>\n\nint main(void) {\n    printf("\\n");\n    return 0;\n}\n' },
    csharp: { label: "C#", wbLanguage: "C#", wbName: /./, mode: "text/x-csharp",
        template: 'using System;\n\npublic class Program {\n    public static void Main() {\n        Console.WriteLine("");\n    }\n}\n' },
    go: { label: "Go", wbLanguage: "Go", wbName: /^go-/, mode: "text/x-go",
        template: 'package main\n\nimport (\n\t"bufio"\n\t"fmt"\n\t"os"\n)\n\nfunc main() {\n\treader := bufio.NewReader(os.Stdin)\n\t_ = reader\n\tfmt.Println("")\n}\n' },
    rust: { label: "Rust", wbLanguage: "Rust", wbName: /^rust-/, mode: "rust",
        template: 'use std::io::{self, Read};\n\nfn main() {\n    let mut input = String::new();\n    io::stdin().read_to_string(&mut input).unwrap();\n    println!("");\n}\n' },
    ruby: { label: "Ruby", wbLanguage: "Ruby", wbName: /^ruby-/, mode: "ruby",
        template: 'lines = STDIN.read.split("\\n")\nputs ""\n' },
    typescript: { label: "TypeScript", wbLanguage: "TypeScript", wbName: /^typescript-/, mode: "javascript",
        template: 'import * as fs from "fs";\n\nconst lines: string[] = fs.readFileSync(0, "utf8").split("\\n");\nconsole.log("");\n' }
};

window.changeOALanguage = function() {
    const lang = document.getElementById('languageSelect').value;
    currentOALanguage = lang;
    const cfg = OA_LANGS[lang] || OA_LANGS.python;
    if (window.cmEditor) {
        window.cmEditor.setOption("mode", cfg.mode);
        window.cmEditor.setValue(cfg.template);
    } else {
        document.getElementById('editorInput').value = cfg.template;
    }
};

// Wandbox (wandbox.org) — free, no signup, no API key, and its responses
// include Access-Control-Allow-Origin: * (confirmed via the project's own
// README), so it can be called directly from the browser. Replaces both
// the dead public Piston API and the Judge0/RapidAPI path — no Edge
// Function proxy needed for code execution at all.
let wandboxCompilers = null;

async function resolveWandboxCompilers() {
    if (wandboxCompilers) return wandboxCompilers;
    const res = await fetch("https://wandbox.org/api/list.json");
    if (!res.ok) throw new Error(`Wandbox list error ${res.status}`);
    const list = await res.json();
    const resolved = {};
    for (const [key, cfg] of Object.entries(OA_LANGS)) {
        const options = list.filter(c => c.language === cfg.wbLanguage && !/head|trunk|master/i.test(c.name));
        const preferred = options.filter(c => cfg.wbName.test(c.name));
        const pool = (preferred.length ? preferred : options).map(c => c.name);
        pool.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        if (pool[0]) resolved[key] = pool[0];
    }
    wandboxCompilers = resolved;
    syncLanguageDropdown();
    return wandboxCompilers;
}

function syncLanguageDropdown() {
    const select = document.getElementById('languageSelect');
    if (!select || !wandboxCompilers) return;
    const have = new Set([...select.options].map(o => o.value));
    for (const key of Object.keys(OA_LANGS)) {
        if (have.has(key) || !wandboxCompilers[key]) continue;
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = OA_LANGS[key].label;
        select.appendChild(opt);
    }
}

let jsWorkerUrl = null;

function runJavaScriptInBrowser(code, stdin) {
    return new Promise((resolve, reject) => {
        if (!jsWorkerUrl) {
            const src = `
self.onmessage = (e) => {
  const out = [];
  const err = [];
  const stdin = e.data.stdin;
  const fmt = (a) => a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  const console = { log: (...a) => out.push(fmt(a)), error: (...a) => err.push(fmt(a)), warn: (...a) => err.push(fmt(a)), info: (...a) => out.push(fmt(a)) };
  const fs = { readFileSync: () => stdin };
  const readline = { createInterface: () => {
    const handlers = {};
    const rl = { on: (ev, fn) => { handlers[ev] = fn; return rl; }, close: () => {} };
    setTimeout(() => { stdin.split('\\n').forEach(l => handlers.line && handlers.line(l)); handlers.close && handlers.close(); }, 0);
    return rl;
  } };
  const require = (m) => { if (m === 'fs') return fs; if (m === 'readline') return readline; throw new Error('Module not available: ' + m); };
  const process = { stdin: { on: () => {} }, argv: [], exit: () => {}, stdout: { write: (s) => out.push(String(s).replace(/\\n$/, '')) } };
  try {
    new Function('require', 'console', 'process', e.data.code)(require, console, process);
  } catch (ex) {
    err.push(String(ex && ex.stack ? ex.stack : ex));
  }
  setTimeout(() => self.postMessage({ stdout: out.join('\\n') + (out.length ? '\\n' : ''), stderr: err.join('\\n') }), 50);
};`;
            jsWorkerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        }
        const worker = new Worker(jsWorkerUrl);
        const timer = setTimeout(() => { worker.terminate(); reject(new Error("Time limit exceeded")); }, 8000);
        worker.onmessage = (e) => {
            clearTimeout(timer);
            worker.terminate();
            resolve({ stdout: e.data.stdout || "", stderr: e.data.stderr || "", compile_error: "", status: e.data.stderr ? "1" : "0" });
        };
        worker.onerror = (ev) => { clearTimeout(timer); worker.terminate(); reject(new Error(ev.message || "JavaScript runtime failed")); };
        worker.postMessage({ code, stdin: stdin || "" });
    });
}

let pyWorker = null;
let pyWorkerReady = false;

function pythonWorkerSource() {
    const py = [
        "import sys, io, traceback",
        "sys.stdin = io.StringIO(__stdin)",
        "_o = io.StringIO(); _e = io.StringIO()",
        "sys.stdout = _o; sys.stderr = _e",
        "try:",
        "    exec(compile(__code, '<solution>', 'exec'), {'__name__': '__main__'})",
        "except SystemExit:",
        "    pass",
        "except BaseException:",
        "    traceback.print_exc()",
        "sys.stdout = sys.__stdout__; sys.stderr = sys.__stderr__",
        "(_o.getvalue(), _e.getvalue())"
    ].join("\n");
    return `
importScripts('https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js');
let py = null;
self.onmessage = async (e) => {
  try {
    if (!py) { py = await loadPyodide(); self.postMessage({ ready: true }); }
    py.globals.set('__code', e.data.code);
    py.globals.set('__stdin', e.data.stdin);
    const out = await py.runPythonAsync(${JSON.stringify(py)});
    const parts = out.toJs();
    out.destroy && out.destroy();
    self.postMessage({ stdout: parts[0], stderr: parts[1] });
  } catch (err) {
    self.postMessage({ stdout: '', stderr: String(err) });
  }
};`;
}

function runPythonInBrowser(code, stdin) {
    return new Promise((resolve, reject) => {
        if (!pyWorker) {
            pyWorker = new Worker(URL.createObjectURL(new Blob([pythonWorkerSource()], { type: 'text/javascript' })));
            pyWorkerReady = false;
        }
        const worker = pyWorker;
        const limit = pyWorkerReady ? 10000 : 45000;
        const timer = setTimeout(() => {
            worker.terminate();
            pyWorker = null;
            reject(new Error("Time limit exceeded"));
        }, limit);
        worker.onmessage = (e) => {
            if (e.data.ready) { pyWorkerReady = true; return; }
            clearTimeout(timer);
            resolve({ stdout: e.data.stdout || "", stderr: e.data.stderr || "", compile_error: "", status: e.data.stderr ? "1" : "0" });
        };
        worker.onerror = (err) => { clearTimeout(timer); worker.terminate(); pyWorker = null; reject(new Error(err.message || "Python runtime failed")); };
        worker.postMessage({ code, stdin: stdin || "" });
    });
}

async function executeViaWandbox(sourceCode, stdin, languageKey) {
    try {
        const compilers = await resolveWandboxCompilers();
        const compiler = compilers[languageKey];
        if (!compiler) throw new Error(`${OA_LANGS[languageKey]?.label || languageKey} is not available right now.`);
        const res = await fetch("https://wandbox.org/api/compile.json", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ compiler, code: sourceCode, stdin: stdin || "" }),
        });
        if (!res.ok) throw new Error(`Wandbox error ${res.status}`);
        const result = await res.json();
        return {
            stdout: result.program_output || "",
            stderr: result.program_error || "",
            compile_error: result.compiler_error || "",
            status: result.status,
        };
    } catch (err) {
        if (languageKey === "python") {
            console.warn("Online runner failed, running Python in the browser instead:", err.message);
            return runPythonInBrowser(sourceCode, stdin);
        }
        if (languageKey === "javascript") {
            console.warn("Online runner failed, running JavaScript in the browser instead:", err.message);
            return runJavaScriptInBrowser(sourceCode, stdin);
        }
        throw err;
    }
}

window.runTestCompilation = async function() {
    const terminal = document.getElementById('terminalLog');
    const userCode = window.cmEditor ? window.cmEditor.getValue() : document.getElementById('editorInput').value;
    terminal.innerHTML = `<span style="color: var(--primary);">[System] Packaging payload... Routing to container...</span><br>`;

    // If a verified question is loaded, run against its first test case's
    // real input so Compile & Run is actually useful for sanity-checking,
    // not just a blind syntax check with no stdin.
    const sampleStdin = (window.currentOAQuestionData && window.currentOAQuestionData.test_cases?.[0])
        ? window.currentOAQuestionData.test_cases[0].input
        : '';
    if (sampleStdin) {
        terminal.innerHTML += `<span style="color: var(--muted, #888);">[System] Using test case 1's input as stdin.</span><br>`;
    }

    try {
        const result = await executeViaWandbox(userCode, sampleStdin, currentOALanguage);

        if (result.compile_error) {
            terminal.innerHTML += `<br><span style="color: var(--danger);">[Compilation Error]</span><br><pre style="margin:0; white-space: pre-wrap; font-family:'Fira Code';">${result.compile_error}</pre>`;
        } else if (result.status !== "0" && result.status !== 0) {
            terminal.innerHTML += `<br><span style="color: var(--warning);">[Runtime Exception]</span><br><pre style="margin:0; white-space: pre-wrap; font-family:'Fira Code';">${result.stderr || result.stdout}</pre>`;
        } else {
            terminal.innerHTML += `<br><span style="color: var(--success);">[Execution Complete] Output:</span><br><pre style="margin:0; white-space: pre-wrap; color: var(--success); font-family:'Fira Code';">${result.stdout}</pre>`;
        }
    } catch (err) {
        terminal.innerHTML += `<br><span style="color: var(--danger);">[Server Error] Could not reach execution engine: ${err.message}</span>`;
    }
};

let gradingInFlight = false;

window.finishOA = async function() {
    if (gradingInFlight) return;
    const terminal = document.getElementById('terminalLog');
    const userCode = window.cmEditor ? window.cmEditor.getValue() : document.getElementById('editorInput').value;
    const line = (color, text) => { terminal.innerHTML += `<br><span style="color: ${color};">${text}</span>`; terminal.scrollTop = terminal.scrollHeight; };

    if (!window.currentOAQuestionData) {
        line('var(--warning)', "[System] This is a practice problem without stored tests, so no score was recorded. Use Run to check your output.");
        return;
    }

    gradingInFlight = true;
    line('var(--primary)', "[System] Grading your submission against hidden test cases. This can take up to 30 seconds...");
    try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) throw new Error("Please sign in again.");
        const response = await fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${supabaseKey}`, 'apikey': supabaseKey },
            body: JSON.stringify({
                action: 'grade_oa',
                userToken: session.access_token,
                payload: { questionId: String(window.currentOAQuestionData.id), language: currentOALanguage, code: userCode }
            })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);

        if (result.compileError) {
            line('var(--danger)', "[Compilation Error] Nothing was scored.");
            terminal.innerHTML += `<pre style="margin:0; white-space: pre-wrap; font-family:'Fira Code';">${escapeHtml(result.compileError)}</pre>`;
            return;
        }

        const marks = result.results.map(r => `Test ${r.n}: ${r.verdict === 'pass' ? 'passed' : r.verdict}`).join('<br>');
        line(result.score === 100 ? 'var(--success)' : 'var(--warning)', `[Result] ${result.passed}/${result.total} test cases passed (${result.score}/100).`);
        terminal.innerHTML += `<br><span style="color: var(--muted, #888);">${marks}</span>`;
        const firstRuntime = result.results.find(r => r.detail);
        if (firstRuntime) terminal.innerHTML += `<pre style="margin:0; white-space: pre-wrap; font-family:'Fira Code';">${escapeHtml(firstRuntime.detail)}</pre>`;
        if (!result.saved) line('var(--warning)', "[System] The score could not be saved to your profile.");
        if (result.score === 100 && window.currentDailyId) markDailySolved(window.currentDailyId);

        setTimeout(async () => {
            await refreshDashboardProfile();
            navigateTo('view-dashboard');
        }, 8000);
    } catch (err) {
        line('var(--danger)', `[System Error] ${escapeHtml(err.message)}`);
    } finally {
        gradingInFlight = false;
    }
};

// ==========================================
// 5. LIVE AI INTERVIEW
// ==========================================
let faceLandmarker = null;
let lastVideoTime = -1;
let currentRound = "";
let questionCount = 0;
const QUESTIONS_PER_ROUND = 6;
let interviewSession = null;
let currentQuestion = null;
let questionReadyAt = 0;
let answerStartedAt = 0;
let isRecordingAnswer = false;
let focusSamples = 0;
let attentiveSamples = 0;
// FER frame collection — populated during recording, consumed in processAnswer
let ferFrames = [];
let lastFaceBbox = null; // updated by predictWebcamLoop

const FILLER_WORDS = new Set([
    "um", "uh", "erm", "ah", "like", "actually", "basically", "literally",
    "okay", "so", "right", "you know", "i mean"
]);

const QUESTION_BANK = {
    TECHNICAL: [
        { id: "tech-arrays-1", topic: "Arrays", difficulty: "Medium", prompt: "Walk me through how you would find the longest subarray with at most K distinct values. Include complexity and edge cases." },
        { id: "tech-arrays-2", topic: "Arrays", difficulty: "Medium", prompt: "How would you solve two sum if the array is sorted? Explain the pointer movement and why it is correct." },
        { id: "tech-graphs-1", topic: "Graphs", difficulty: "Medium", prompt: "Explain how you would detect a cycle in a directed graph, and when you would choose DFS versus topological sorting." },
        { id: "tech-graphs-2", topic: "Graphs", difficulty: "Medium", prompt: "Given a grid of islands and water, explain how you would count connected components and analyze the runtime." },
        { id: "tech-dp-1", topic: "Dynamic Programming", difficulty: "Medium", prompt: "Describe how you recognize a dynamic programming problem and build the recurrence for coin change." },
        { id: "tech-dp-2", topic: "Dynamic Programming", difficulty: "Medium-Hard", prompt: "Explain the difference between memoization and tabulation using longest common subsequence as the example." },
        { id: "tech-system-1", topic: "System Design", difficulty: "Medium", prompt: "Design a URL shortener at a high level. Cover APIs, storage, redirects, and one scaling bottleneck." },
        { id: "tech-system-2", topic: "System Design", difficulty: "Medium", prompt: "Design a notification service. Discuss queues, retries, idempotency, and delivery guarantees." },
        { id: "tech-debugging-1", topic: "Debugging", difficulty: "Medium", prompt: "A production endpoint suddenly has p95 latency spikes. How would you investigate and prioritize fixes?" },
        { id: "tech-debugging-2", topic: "Debugging", difficulty: "Medium", prompt: "A memory leak appears after a deployment. What signals would you inspect and how would you isolate the cause?" }
    ],
    DATA: [
        { id: "data-sql-1", topic: "SQL", difficulty: "Medium", prompt: "Write and explain a query to find the second-highest salary per department. Walk through window functions vs subquery approaches." },
        { id: "data-sql-2", topic: "SQL", difficulty: "Medium", prompt: "You have a user events table with 500 million rows. A query on it is slow. What indexes would you consider and why?" },
        { id: "data-stats-1", topic: "Statistics", difficulty: "Medium", prompt: "Explain the difference between Type I and Type II errors. How do you decide acceptable thresholds in an A/B test?" },
        { id: "data-stats-2", topic: "Statistics", difficulty: "Medium", prompt: "A metric moved 10% after a product change. Walk me through how you would determine if the change caused it." },
        { id: "data-product-1", topic: "Product Metrics", difficulty: "Medium", prompt: "DAU dropped 15% overnight. How do you diagnose the cause? What data would you pull first?" },
        { id: "data-product-2", topic: "Product Metrics", difficulty: "Medium", prompt: "How would you design the metrics framework for a new notification feature? Include guardrail and success metrics." },
        { id: "data-ml-1", topic: "Machine Learning", difficulty: "Medium", prompt: "You are asked to build a churn prediction model. Walk through your approach from problem framing to evaluation." },
        { id: "data-ml-2", topic: "Machine Learning", difficulty: "Medium", prompt: "Explain overfitting. What techniques do you use to detect and address it in a classification model?" },
        { id: "data-pipeline-1", topic: "Data Engineering", difficulty: "Medium", prompt: "Describe how you would design a pipeline to ingest clickstream data at 100k events per second into a data warehouse." },
        { id: "data-pipeline-2", topic: "Data Engineering", difficulty: "Medium", prompt: "What is the difference between a data lake and a data warehouse? When would you use each?" }
    ],
    FRONTEND: [
        { id: "fe-js-1", topic: "JavaScript", difficulty: "Medium", prompt: "Explain the event loop and why it matters for building responsive UIs. Include micro-tasks vs macro-tasks." },
        { id: "fe-js-2", topic: "JavaScript", difficulty: "Medium", prompt: "What is the difference between var, let, and const in terms of scope and hoisting? Give an example where the distinction matters." },
        { id: "fe-react-1", topic: "React", difficulty: "Medium", prompt: "Explain the React reconciliation algorithm and how keys affect component re-rendering." },
        { id: "fe-react-2", topic: "React", difficulty: "Medium", prompt: "When would you use useCallback versus useMemo? Walk me through a concrete example of each." },
        { id: "fe-perf-1", topic: "Performance", difficulty: "Medium", prompt: "Walk me through how you would identify and fix a slow initial page load. Name the metrics you target and tools you use." },
        { id: "fe-perf-2", topic: "Performance", difficulty: "Medium", prompt: "Explain code splitting and lazy loading. When should you apply them and what tradeoffs do they introduce?" },
        { id: "fe-css-1", topic: "CSS & Layout", difficulty: "Medium", prompt: "Explain the difference between CSS Grid and Flexbox. Which would you use for a dashboard layout and why?" },
        { id: "fe-css-2", topic: "CSS & Layout", difficulty: "Medium", prompt: "What are CSS custom properties? How would you use them to implement a theme-switching system?" },
        { id: "fe-arch-1", topic: "Architecture", difficulty: "Medium", prompt: "Describe how you would architect a large React application for a team of 10 engineers. Focus on folder structure, state management, and shared components." },
        { id: "fe-arch-2", topic: "Architecture", difficulty: "Medium", prompt: "What is the difference between CSR, SSR, and SSG? Which would you choose for a public e-commerce storefront and why?" }
    ],
    HR: [
        { id: "hr-star-1", topic: "Ownership", difficulty: "Medium", prompt: "Tell me about a time you took ownership of a difficult project. Use the STAR structure." },
        { id: "hr-star-2", topic: "Ownership", difficulty: "Medium", prompt: "Tell me about a time you noticed a problem that was not assigned to you and fixed it anyway." },
        { id: "hr-conflict-1", topic: "Conflict", difficulty: "Medium", prompt: "Tell me about a disagreement with a teammate and how you handled it." },
        { id: "hr-conflict-2", topic: "Conflict", difficulty: "Medium", prompt: "Describe a time you received critical feedback. How did you respond and what changed?" },
        { id: "hr-failure-1", topic: "Learning", difficulty: "Medium", prompt: "Describe a failure or mistake. What did you change afterward?" },
        { id: "hr-failure-2", topic: "Learning", difficulty: "Medium", prompt: "Tell me about a time you had to learn something quickly to complete a project." },
        { id: "hr-pressure-1", topic: "Execution", difficulty: "Medium", prompt: "Tell me about a time you had to deliver under a tight deadline." },
        { id: "hr-pressure-2", topic: "Execution", difficulty: "Medium", prompt: "Tell me about a time priorities changed suddenly. How did you decide what to do first?" },
        { id: "hr-communication-1", topic: "Communication", difficulty: "Medium", prompt: "Give an example of explaining a technical idea to someone non-technical." },
        { id: "hr-communication-2", topic: "Communication", difficulty: "Medium", prompt: "Tell me about a time you had to align multiple people who had different expectations." }
    ]
};

const ROLE_OPTIONS = {
    full: {
        label: "Mock interview",
        round: "LIVE",
        bankKey: "TECHNICAL",
        scoringRole: "default",
        title: "Live mock interview"
    },
    swe: {
        label: "SWE Intern",
        round: "TECHNICAL",
        bankKey: "TECHNICAL",
        scoringRole: "swe_intern",
        title: "Live Session: SWE Intern Evaluation"
    },
    data: {
        label: "Data Scientist",
        round: "TECHNICAL",
        bankKey: "DATA",
        scoringRole: "data_science",
        title: "Live Session: Data Science Evaluation"
    },
    frontend: {
        label: "Frontend Engineer",
        round: "TECHNICAL",
        bankKey: "FRONTEND",
        scoringRole: "frontend",
        title: "Live Session: Frontend Evaluation"
    },
    behavioral: {
        label: "Behavioral / HR",
        round: "HR",
        bankKey: "HR",
        scoringRole: "behavioral",
        title: "Live Session: Behavioral Evaluation"
    },
    TECHNICAL: {
        label: "Technical",
        round: "TECHNICAL",
        bankKey: "TECHNICAL",
        scoringRole: "swe_intern",
        title: "Live Session: Technical Evaluation"
    },
    HR: {
        label: "Behavioral / HR",
        round: "HR",
        bankKey: "HR",
        scoringRole: "behavioral",
        title: "Live Session: Behavioral Evaluation"
    }
};

const startBtn = document.getElementById('startBtn');
const userText = document.getElementById('userText');
const aiText = document.getElementById('aiText');
const videoElement = document.getElementById('webcam');

window.startInterviewFlow = function() {
    const roleOption = ROLE_OPTIONS.full;
    currentRound = roleOption.round; questionCount = 0;
    interviewSession = createInterviewSession(roleOption);
    live = { phase: 'idle', history: [], turns: [], problem: null, turnCount: 0 };
    currentQuestion = null;
    questionReadyAt = 0;
    answerStartedAt = 0;
    isRecordingAnswer = false;
    answerBuffer = '';
    focusSamples = 0;
    attentiveSamples = 0;
    startBtn.style.display = "inline-flex";
    userText.textContent = "Waiting for you to start.";
    aiText.textContent = "Connecting...";
    document.getElementById('liveProblem').hidden = true;
    document.getElementById('liveScratch').hidden = true;
    document.getElementById('liveCode').value = '';
    navigateTo('view-interview');
    document.getElementById('roundTitleText').textContent = roleOption.title;
    startBtn.textContent = "Start interview";
    startBtn.disabled = false;
};

function shuffle(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function createInterviewSession(roleOption) {
    return {
        round: roleOption.round,
        role: roleOption.scoringRole,
        roleLabel: roleOption.label,
        asked: new Set(),
        answers: [],
        latestScore: null
    };
}

let live = null;
let answerBuffer = '';
let resultTimes = [];
let userStopped = false;
const MAX_TURNS = 10;
const PROBLEM_TOPICS = ["Arrays", "Strings", "Hashing", "Trees", "Graphs", "Dynamic Programming", "Greedy", "Binary Search", "Sliding Window"];

function interviewerSays(text, record = true) {
    if (record) live.history.push({ role: 'interviewer', text });
    startBtn.textContent = "Interviewer speaking...";
    startBtn.disabled = true;
    speakInterviewerText(text, () => {
        questionReadyAt = performance.now();
        startRecording();
    });
}

function startRecording() {
    if (!recognition) return;
    if (!document.getElementById('view-interview').classList.contains('active-view')) return;
    window.speechSynthesis.cancel();
    setTimeout(() => {
        answerStartedAt = performance.now();
        isRecordingAnswer = true;
        userStopped = false;
        answerBuffer = '';
        resultTimes = [];
        focusSamples = 0;
        attentiveSamples = 0;
        ferFrames = [];
        userText.textContent = "Listening...";
        try {
            recognition.start();
        } catch (e) {
            console.warn("Recognition start error:", e);
        }
        startBtn.textContent = "Finish answer";
        startBtn.disabled = false;
    }, 400);
}

let currentUtteranceId = 0;
window._activeUtterance = null; // Fix for Chrome garbage collection bug

function speakInterviewerText(text, onEnd) {
    aiText.textContent = text;
    window.speechSynthesis.cancel();
    currentUtteranceId++;
    const thisId = currentUtteranceId;
    const utterance = new SpeechSynthesisUtterance(text);
    window._activeUtterance = utterance; // Keep a global reference so it isn't dropped
    let finished = false;
    const finish = () => {
        if (finished || currentUtteranceId !== thisId) return;
        finished = true;
        onEnd?.();
    };
    // Dynamic fallback timer based on text length (roughly 100ms per char + baseline)
    const fallbackTimer = setTimeout(finish, Math.max(text.length * 100, 10000));
    utterance.onend = () => {
        clearTimeout(fallbackTimer);
        finish();
    };
    utterance.onerror = () => {
        clearTimeout(fallbackTimer);
        finish();
    };
    window.speechSynthesis.speak(utterance);
}

async function initializeSystem() {
    try {
        aiText.textContent = "Starting up...";

        // Load FER model in parallel with MediaPipe (non-blocking)
        loadFerModel();

        const filesetResolver = await FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.8/wasm");
        faceLandmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
            baseOptions: { modelAssetPath: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task", delegate: "GPU" },
            outputFaceBlendshapes: true, runningMode: "VIDEO", numFaces: 1
        });

        aiText.textContent = "Turning on your camera and microphone...";
        const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 480, height: 360 }, audio: true });
        videoElement.srcObject = stream;
        videoElement.muted = true; // Prevents the mic from playing out of your speakers (echo loop)
        videoElement.addEventListener('loadeddata', predictWebcamLoop);

        startBtn.textContent = "Getting ready...";
        startBtn.disabled = true;
        beginLiveInterview();
    } catch (e) {
        aiText.textContent = "Camera is unavailable, so focus and expression scores will be skipped. Continuing with your voice only.";
        startBtn.textContent = "Getting ready...";
        startBtn.disabled = true;
        beginLiveInterview();
    }
}

function predictWebcamLoop() {
    if (!faceLandmarker || !videoElement.srcObject) return;
    let startTimeMs = performance.now();
    if (videoElement.currentTime !== lastVideoTime) {
        lastVideoTime = videoElement.currentTime;
        const results = faceLandmarker.detectForVideo(videoElement, startTimeMs);

        const presenceBadge = document.getElementById('presenceBadge');
        const gazeBadge = document.getElementById('gazeBadge');

        if (results.faceLandmarks && results.faceLandmarks.length > 0) {
            presenceBadge.textContent = "Face found"; presenceBadge.style.color = "var(--success)";

            // Extract face bounding box from landmarks for FER cropping
            const lm = results.faceLandmarks[0];
            const xs = lm.map(p => p.x), ys = lm.map(p => p.y);
            lastFaceBbox = {
                x: Math.min(...xs), y: Math.min(...ys),
                width: Math.max(...xs) - Math.min(...xs),
                height: Math.max(...ys) - Math.min(...ys)
            };

            // Collect FER frame every ~200ms during recording (throttle to ~5fps)
            if (isRecordingAnswer && isFerReady()) {
                const now = performance.now();
                if (!predictWebcamLoop._lastFerTime || now - predictWebcamLoop._lastFerTime > 200) {
                    predictWebcamLoop._lastFerTime = now;
                    const probs = inferFrame(videoElement, lastFaceBbox);
                    if (probs) ferFrames.push(probs);
                }
            }

            if (results.faceBlendshapes && results.faceBlendshapes[0]) {
                const shapes = results.faceBlendshapes[0].categories;
                const lookLeft = shapes.find(s => s.categoryName === "eyeLookOutLeft")?.score || 0;
                const lookRight = shapes.find(s => s.categoryName === "eyeLookOutRight")?.score || 0;
                const isAttentive = lookLeft <= 0.4 && lookRight <= 0.4;
                if (isRecordingAnswer) {
                    focusSamples++;
                    if (isAttentive) attentiveSamples++;
                }
                if (!isAttentive) {
                    gazeBadge.textContent = "Looking away"; gazeBadge.style.color = "var(--warning)";
                } else {
                    gazeBadge.textContent = "Focused"; gazeBadge.style.color = "var(--success)";
                }
            }
        } else {
            presenceBadge.textContent = "No face found"; presenceBadge.style.color = "var(--danger)";
            gazeBadge.textContent = "No signal"; gazeBadge.style.color = "var(--danger)";
            lastFaceBbox = null;
        }
    }
    window.requestAnimationFrame(predictWebcamLoop);
}

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = SpeechRecognition ? new SpeechRecognition() : null;
if (recognition) {
    recognition.lang = 'en-US';
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
        for (let i = event.resultIndex; i < event.results.length; i++) {
            if (event.results[i].isFinal) { answerBuffer += ' ' + event.results[i][0].transcript; resultTimes.push(performance.now()); }
        }
        userText.textContent = `"${answerBuffer.trim()}"`;
    };
    recognition.onerror = (event) => {
        if (event.error === 'no-speech' || event.error === 'aborted') return;
        console.error("Speech recognition error:", event.error);
        isRecordingAnswer = false;
        userStopped = false;
        startBtn.textContent = "Try again";
        startBtn.disabled = false;
        live.phase = 'retry-listen';
    };
    recognition.onend = () => {
        if (userStopped) {
            userStopped = false;
            isRecordingAnswer = false;
            finishTurn();
            return;
        }
        if (isRecordingAnswer) {
            try { recognition.start(); } catch (e) {}
        }
    };
}

startBtn.addEventListener('click', () => {
    if (!recognition) { alert("Speech recognition is not supported in this browser. Please use Chrome or Edge."); return; }
    if (isRecordingAnswer) {
        userStopped = true;
        startBtn.textContent = "Thinking...";
        startBtn.disabled = true;
        recognition.stop();
        return;
    }
    if (!live) return;
    if (live.phase === 'idle') {
        startBtn.textContent = "Getting ready...";
        startBtn.disabled = true;
        initializeSystem();
    } else if (live.phase === 'retry-listen') {
        live.phase = live.problem ? 'problem' : 'intro';
        startRecording();
    } else if (live.phase === 'retry-llm') {
        live.phase = 'problem';
        interviewerTurn();
    }
});

// Show the confidence overlay and return a Promise that resolves with the rating (1–5 or null)

const HEDGE_PATTERN = /\b(i think|i guess|maybe|perhaps|probably|not sure|i am not sure|i'm not sure|kind of|sort of|i don't know|i do not know|might be|i believe|i suppose|something like|um sure|not certain)\b/gi;

function countLongPauses(times) {
    let n = 0;
    for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > 2500) n++;
    return n;
}

function inferConfidence(turns, composure) {
    const text = turns.map(t => t.text).join(' ');
    const words = Math.max(1, countWords(text));
    const hedgeRate = ((text.match(HEDGE_PATTERN) || []).length / words) * 100;
    const totalWords = turns.reduce((n, t) => n + t.delivery.words, 0) || 1;
    const fillerRate = turns.reduce((n, t) => n + (t.delivery.fillerRate ?? 0) * t.delivery.words, 0) / totalWords;
    const lat = turns.map(t => t.delivery.latencySec).filter(v => v != null);
    const latency = lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : 3;
    const pausesPerTurn = turns.length ? turns.reduce((n, t) => n + t.pauses, 0) / turns.length : 0;

    const speech = [
        100 - Math.min(100, hedgeRate * 14),
        100 - Math.min(100, fillerRate * 12),
        100 - Math.min(100, Math.max(0, latency - 3) * 10),
        100 - Math.min(100, pausesPerTurn * 25)
    ];
    const speechScore = speech.reduce((a, b) => a + b, 0) / speech.length;
    const blended = composure == null ? speechScore : speechScore * 0.7 + composure * 0.3;
    const value = 1 + (Math.max(0, Math.min(100, blended)) / 100) * 4;
    return { value: Math.round(value * 10) / 10, hedgeRate, pausesPerTurn };
}

function currentScratch() {
    return document.getElementById('liveCode').value.trim();
}

async function callChat(system, messages, maxTokens = 400) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error("Please sign in again.");
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetch(PROXY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${supabaseKey}`, 'apikey': supabaseKey },
            signal: controller.signal,
            body: JSON.stringify({
                action: 'chat',
                userToken: session.access_token,
                payload: { system, messages, maxTokens, geminiModel: typeof activeResolvedModel !== 'undefined' ? activeResolvedModel : null }
            })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
        return result.text;
    } catch (err) {
        throw new Error(err.name === 'AbortError' ? "The interviewer took too long to respond." : err.message);
    } finally {
        clearTimeout(timeoutId);
    }
}

async function beginLiveInterview() {
    live.phase = 'intro';
    interviewerSays("Hi, thanks for joining. Before we get to the problem, tell me a little about yourself and one project you are proud of.");
}

async function finishTurn() {
    const text = answerBuffer.trim();
    startBtn.disabled = true;
    startBtn.textContent = "Thinking...";

    if (!text) {
        interviewerSays("Sorry, I did not catch that. Could you say it again?", false);
        return;
    }

    const endedAt = performance.now();
    live.turns.push({
        delivery: buildDeliveryMetrics(text, endedAt),
        focusSamples,
        attentiveSamples,
        frames: [...ferFrames],
        pauses: countLongPauses(resultTimes),
        text
    });
    const code = currentScratch();
    live.history.push({ role: 'candidate', text, code: code && code !== live.lastCodeSent ? code : '' });
    if (code) live.lastCodeSent = code;
    live.turnCount++;

    if (live.phase === 'intro') {
        await presentProblem();
        return;
    }
    await interviewerTurn();
}

async function presentProblem() {
    const weak = intelligenceProfile?.weak_topics?.[0]?.topic;
    const seededTopics = await getSeededTopics();
    const pool = seededTopics.length ? seededTopics : PROBLEM_TOPICS;
    const topic = weak && pool.includes(weak) && Math.random() < 0.5
        ? weak
        : pool[Math.floor(Math.random() * pool.length)];

    let problem = null;
    try {
        const seeded = await fetchSeededQuestion(topic);
        if (seeded) problem = { title: seeded.title, topic: seeded.topic, prompt: seeded.prompt };
    } catch (e) {
        console.warn("Could not load a problem from the question bank:", e.message);
    }
    if (!problem) {
        const bank = QUESTION_BANK.TECHNICAL;
        const q = bank[Math.floor(Math.random() * bank.length)];
        problem = { title: "Discussion question", topic: q.topic, prompt: q.prompt };
    }
    live.problem = problem;
    live.phase = 'problem';

    document.getElementById('liveProblemTitle').textContent = problem.title;
    document.getElementById('liveProblemText').textContent = problem.prompt;
    document.getElementById('liveProblem').hidden = false;
    document.getElementById('liveScratch').hidden = false;

    interviewerSays(`Thanks. The problem is on your screen: ${problem.title}. Read it through, ask me anything that is unclear, and then talk me through how you would approach it before you write any code.`);
}

function interviewerSystemPrompt() {
    const p = live.problem;
    return `You are a senior software engineer running a live technical interview over voice. The candidate has already told you about themselves.
The problem on their screen: "${p.title}".
${p.prompt}

How you behave:
- Speak like a real interviewer in 1 to 3 short sentences. No lists, no markdown, no emojis, and never read code aloud.
- React to what the candidate just said, then push their thinking: ask why, ask about edge cases, ask about time and space complexity, ask for an alternative approach, or give a concrete input that might break their idea.
- Never reveal the solution. If they are stuck, nudge with a question first, and give a bigger hint only if they are still stuck after that.
- If their idea is wrong, do not say so outright. Ask a question with a concrete counterexample so they find the flaw themselves.
- When they have a sound approach, ask for the complexity, then ask them to write the code in the scratchpad, then review it by asking about specific lines or inputs, then ask one follow-up variation.
- If they ask a clarifying question about the problem, answer it directly and briefly.
- This is turn ${live.turnCount} of at most ${MAX_TURNS}. When the discussion has covered approach, complexity and code, or the turn limit is reached, thank them and close the interview.
- End every reply with a last line that is exactly [[CONTINUE]] or [[END]] and nothing after it.`;
}

async function interviewerTurn() {
    startBtn.textContent = "Thinking...";
    startBtn.disabled = true;
    const messages = [{ role: 'user', content: '(The interview begins.)' }];
    for (const h of live.history) {
        if (h.role === 'interviewer') {
            messages.push({ role: 'assistant', content: h.text });
        } else {
            const body = h.code ? `${h.text}\n\n[Candidate's scratchpad]\n${h.code}` : h.text;
            messages.push({ role: 'user', content: body });
        }
    }

    let reply;
    try {
        reply = await callChat(interviewerSystemPrompt(), messages, 220);
    } catch (err) {
        aiText.textContent = `I lost the connection: ${err.message}`;
        startBtn.textContent = "Try again";
        startBtn.disabled = false;
        live.phase = 'retry-llm';
        return;
    }

    const ended = /\[\[END\]\]\s*$/.test(reply) || live.turnCount >= MAX_TURNS;
    const say = reply.replace(/\[\[(CONTINUE|END)\]\]\s*$/, '').trim() || "Let's continue. What would you do next?";

    if (ended) {
        await wrapUpInterview(say);
        return;
    }
    interviewerSays(say);
}

async function wrapUpInterview(closing) {
    live.phase = 'grading';
    live.history.push({ role: 'interviewer', text: closing });
    aiText.textContent = closing;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(closing);
    window.speechSynthesis.speak(utterance);
    startBtn.textContent = "Scoring your interview...";
    startBtn.disabled = true;

    const llm = await gradeLiveInterview();
    window.speechSynthesis.cancel();

    const turns = live.turns;
    const totalWords = turns.reduce((n, t) => n + t.delivery.words, 0);
    const weighted = (key) => totalWords ? turns.reduce((n, t) => n + (t.delivery[key] ?? 0) * t.delivery.words, 0) / totalWords : 0;
    const latencies = turns.map(t => t.delivery.latencySec).filter(v => v != null);
    const samples = turns.reduce((n, t) => n + t.focusSamples, 0);
    const attentive = turns.reduce((n, t) => n + t.attentiveSamples, 0);
    const allFrames = turns.flatMap(t => t.frames);

    interviewSession.answers.push({
        id: `live-${Date.now()}`,
        topic: live.problem.topic,
        prompt: live.problem.title,
        transcript: turns.map(t => t.text).join(' '),
        selfReport: null,
        confidenceSource: 'inferred',
        llm,
        delivery: {
            words: turns.length ? totalWords / turns.length : 0,
            wpm: weighted('wpm'),
            fillerRate: weighted('fillerRate'),
            latencySec: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null
        },
        presence: {
            focusPct: samples ? (attentive / samples) * 100 : null,
            tensionProxy: computeTensionProxy(allFrames),
            voiceSteadiness: null
        }
    });
    let scored = scoreSession(interviewSession.answers, interviewSession.role);
    const inferred = inferConfidence(turns, scored.composites?.composure ?? null);
    interviewSession.answers[interviewSession.answers.length - 1].selfReport = inferred.value;
    interviewSession.latestScore = scoreSession(interviewSession.answers, interviewSession.role);
    renderInterviewReport();
}

async function gradeLiveInterview() {
    const transcript = live.history.map(h => {
        if (h.role === 'interviewer') return `Interviewer: ${h.text}`;
        return `Candidate: ${h.text}${h.code ? `\n[Scratchpad]\n${h.code}` : ''}`;
    }).join('\n');

    const system = `You are a strict, fair technical interview evaluator. You are given the transcript of a voice interview where the candidate solved "${live.problem.title}" (${live.problem.topic}).
Score from 0 to 100:
- correctness: did they reach a valid, working approach and correct code or logic? No working approach means 40 or below. A correct optimal solution reached without hints means 85 or above.
- depth: did they analyse time and space complexity, edge cases and tradeoffs, and handle follow-ups? Needing many hints lowers this.
- structure: did they explain their thinking in a clear order and communicate it well?
Do not inflate scores. Return only valid JSON, no markdown:
{"correctness": number, "depth": number, "structure": number, "summary": "two sentences on how the interview went", "strengths": ["short point", "short point"], "improvements": ["short concrete point", "short concrete point"]}`;

    try {
        const raw = await callChat(system, [{ role: 'user', content: transcript }], 700);
        const parsed = JSON.parse(raw.match(/\{[\s\S]*\}/)[0]);
        const list = (v) => (Array.isArray(v) ? v.map(String).slice(0, 3) : []);
        return {
            correctness: clampScore(Number(parsed.correctness)),
            depth: clampScore(Number(parsed.depth)),
            structure: clampScore(Number(parsed.structure)),
            summary: String(parsed.summary || ''),
            strengths: list(parsed.strengths),
            improvements: list(parsed.improvements)
        };
    } catch (err) {
        console.warn("Interview grading failed, using fallback:", err.message);
        return {
            ...getInterviewRubricFallback(live.turns.map(t => t.text).join(' ')),
            summary: "The AI grader was unavailable, so these scores are a rough estimate from your answers only.",
            strengths: [],
            improvements: []
        };
    }
}

function buildDeliveryMetrics(userInput, answerEndedAt) {
    const words = countWords(userInput);
    const durationSec = Math.max((answerEndedAt - answerStartedAt) / 1000, 1);
    const fillerCount = countFillers(userInput);
    return {
        words,
        wpm: (words / durationSec) * 60,
        fillerRate: words ? (fillerCount / words) * 100 : 0,
        latencySec: questionReadyAt ? Math.max((answerStartedAt - questionReadyAt) / 1000, 0) : null
    };
}

function countWords(text) {
    return (text.toLowerCase().match(/[a-z0-9']+/g) || []).length;
}

function countFillers(text) {
    const lower = text.toLowerCase();
    let count = 0;
    for (const phrase of FILLER_WORDS) {
        const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        count += (lower.match(new RegExp(`\\b${escaped}\\b`, "g")) || []).length;
    }
    return count;
}

async function gradeAnswerWithGemini(userInput, question) {
    const prompt = `You are scoring a mock interview answer.
Question: ${question.prompt}
Topic: ${question.topic}
Candidate answer: ${userInput}

Return only valid JSON with numeric 0-100 fields:
{"correctness": number, "depth": number, "structure": number}
Correctness means factual/task fit. Depth means detail, tradeoffs, examples, and specificity. Structure means clarity and organization.`;

    const rawText = await callGeminiDynamic(prompt);
    return parseRubricJson(rawText);
}

function parseRubricJson(rawText) {
    const jsonText = rawText.match(/\{[\s\S]*\}/)?.[0];
    if (!jsonText) throw new Error("Gemini did not return rubric JSON.");
    const parsed = JSON.parse(jsonText);
    return {
        correctness: clampScore(Number(parsed.correctness)),
        depth: clampScore(Number(parsed.depth)),
        structure: clampScore(Number(parsed.structure))
    };
}

function clampScore(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, value));
}

function formatScore(value) {
    const n = toNum(value);
    return n == null ? "—" : Math.round(n);
}

function scoreWidth(value) {
    const n = toNum(value);
    return n == null ? 0 : Math.max(0, Math.min(100, Math.round(n)));
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    }[char]));
}

function compositeConfidence(answer, compositeName) {
    const weights = CONFIG.weights[compositeName];
    const scored = Object.keys(weights).filter(key => answer.sub[key] != null && !Number.isNaN(answer.sub[key]));
    return scored.length >= Math.min(2, Object.keys(weights).length) ? "OK" : "LOW CONFIDENCE";
}

window.fetchIntelligenceProfile = async function() {
    if (!currentUser) return null;

    // Query the real backend view instead of recomputing (incorrectly,
    // and without topic mapping at all) from raw session rows client-side.
    // security_invoker on the view means RLS on `sessions` still applies,
    // so this only ever returns the current user's own aggregated row.
    const { data, error } = await supabase
        .from('student_intelligence_profile')
        .select('*')
        .maybeSingle();

    if (error) {
        console.warn("Failed to fetch intelligence profile:", error.message);
        return null;
    }

    if (!data) return null;

    return {
        session_count: data.session_count || 0,
        overall_readiness: data.overall_readiness,
        avg_technical: data.avg_technical,
        avg_communication: data.avg_communication,
        avg_composure: data.avg_composure,
        avg_confidence: data.avg_confidence,
        strong_topics: data.strong_topics || [],
        weak_topics: data.weak_topics || [],
        history_trend: data.history_trend || [],
        oa_trend: data.oa_trend || [],
        avg_oa_score: data.avg_oa_score,
        confidence_trend: data.confidence_trend
    };
};

async function saveSessionToSupabase(result, activityType = 'interview') {
    try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) return false;

        const response = await fetch(PROXY_URL, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${supabaseKey}`,
                'apikey': supabaseKey
            },
            body: JSON.stringify({
                action: 'save_session',
                userToken: session.access_token,
                payload: {
                    role: activityType === 'interview' ? (interviewSession?.role || 'default') : 'oa',
                    overall: result.overall,
                    composites: result.composites || null,
                    topic_scores: result.topicScores || null,
                    activity_type: activityType,
                    answers: (activityType === 'interview' && interviewSession?.answers) ? interviewSession.answers.map(a => ({
                        topic: a.topic,
                        prompt: a.prompt,
                        transcript: a.transcript,
                        selfReport: a.selfReport ?? null,
                        llm: a.llm,
                        delivery: a.delivery,
                        presence: a.presence
                    })) : []
                }
            })
        });

        if (!response.ok) {
            const errResult = await response.json().catch(() => ({}));
            throw new Error(errResult.error || `HTTP ${response.status} ${response.statusText}`);
        }
        return true;
    } catch (err) {
        console.warn("Could not save session to Supabase:", err.message);
        return false;
    }
}

let radarChartInstance = null;

async function renderInterviewReport(isHistorical = false) {
    const result = interviewSession.latestScore || scoreSession(interviewSession.answers, interviewSession.role);
    if (!isHistorical) { startBtn.style.display = "none"; if (live) live.phase = 'done'; }

    // Populate the report view
    document.getElementById('reportRoleLabel').textContent =
        `${interviewSession.roleLabel} — Interview Report`;

    // Overall score
    document.getElementById('reportOverallScore').textContent =
        formatScore(result.overall);

    // Weakest topic note
    const first = interviewSession.answers[0];
    document.getElementById('reportWeakNote').textContent =
        first ? `Problem: ${first.prompt} (${first.topic})` : '';
    const fb = first?.llm;
    const fbBox = document.getElementById('reportFeedback');
    if (fbBox) {
        const items = (arr) => (arr || []).map(x => `<li>${escapeHtml(x)}</li>`).join('');
        fbBox.innerHTML = fb?.summary
            ? `<p>${escapeHtml(fb.summary)}</p>${fb.strengths?.length ? `<h4>What went well</h4><ul>${items(fb.strengths)}</ul>` : ''}${fb.improvements?.length ? `<h4>What to work on</h4><ul>${items(fb.improvements)}</ul>` : ''}`
            : '';
    }

    // Composite pills
    const pillLabels = { correctness: 'Correctness', communication: 'Communication', composure: 'Composure (proxy)' };
    document.getElementById('reportCompositePills').innerHTML =
        Object.entries(pillLabels).map(([k, label]) => `
            <div class="composite-pill">
                <span>${label}</span>
                <strong>${formatScore(result.composites[k])}</strong>
            </div>`).join('');

    // Radar chart
    const radarCtx = document.getElementById('radarChart').getContext('2d');
    if (radarChartInstance) radarChartInstance.destroy();
    radarChartInstance = new Chart(radarCtx, {
        type: 'radar',
        data: {
            labels: ['Correctness', 'Communication', 'Composure'],
            datasets: [{
                label: interviewSession.roleLabel,
                data: [
                    result.composites.correctness ?? 0,
                    result.composites.communication ?? 0,
                    result.composites.composure ?? 0
                ],
                backgroundColor: 'rgba(62,107,242,0.16)',
                borderColor: '#3E6BF2',
                pointBackgroundColor: '#7B67E8',
                pointBorderColor: '#fff',
                pointRadius: 5,
                borderWidth: 2
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: {
                r: {
                    min: 0, max: 100,
                    ticks: { stepSize: 25, color: '#5B6678', backdropColor: 'transparent', font: { size: 11 } },
                    grid: { color: 'rgba(27,35,51,0.08)' },
                    angleLines: { color: 'rgba(27,35,51,0.08)' },
                    pointLabels: { color: '#3B4657', font: { size: 13, weight: '600' } }
                }
            },
            plugins: {
                legend: { display: false }
            }
        }
    });

    // Topic bars
    document.getElementById('reportTopicBars').innerHTML =
        Object.entries(result.topicScores)
            .sort((a, b) => (a[1] ?? 0) - (b[1] ?? 0))
            .map(([topic, score]) => `
                <div class="score-row">
                    <span>${escapeHtml(topic)}</span>
                    <strong>${formatScore(score)}</strong>
                    <div class="score-bar"><i style="width:${scoreWidth(score)}%"></i></div>
                </div>`).join('');

    // Per-answer breakdown
    const CONF_LABELS = { 1: '😰 Not confident', 2: '😟 Unsure', 3: '😐 Okay', 4: '🙂 Confident', 5: '😄 Very confident' };
    document.getElementById('reportAnswerList').innerHTML =
        result.perAnswer.map((answer, i) => {
            const raw = interviewSession.answers[i];
            const conf = raw.selfReport ? `${CONF_LABELS[Math.max(1, Math.min(5, Math.round(raw.selfReport)))]} (estimated ${Number(raw.selfReport).toFixed(1)}/5)` : null;
            const confBadge = conf
                ? `<span class="self-report-badge">${conf}</span>`
                : '';
            const transcriptSnippet = raw.transcript.length > 180
                ? raw.transcript.slice(0, 180) + '…'
                : raw.transcript;
            const confidenceFlag = compositeConfidence(answer, 'composure');
            return `
                <div class="answer-review">
                    <div class="answer-detail-meta">
                        <strong>Q${i + 1}.</strong>
                        <span class="topic-tag">${escapeHtml(answer.topic)}</span>
                        ${confBadge}
                        ${confidenceFlag === 'LOW CONFIDENCE'
                            ? `<span style="color:var(--warning); font-size:0.72rem; font-weight:900;">⚠ LOW DATA</span>`
                            : ''}
                    </div>
                    <p style="margin:0.3rem 0 0.5rem; font-size:0.9rem; color:var(--text-soft);">${escapeHtml(raw.prompt)}</p>
                    <p class="answer-transcript">"${escapeHtml(transcriptSnippet)}"</p>
                    <div class="mini-scores">
                        <span>Correctness ${formatScore(answer.composites.correctness)}</span>
                        <span>Communication ${formatScore(answer.composites.communication)}</span>
                        <span>Composure ${formatScore(answer.composites.composure)}</span>
                    </div>
                </div>`;
        }).join('');

    navigateTo('view-report');
    userText.textContent = "Interview complete.";
    if (!isHistorical) {
        const saved = await saveSessionToSupabase(result);
        const note = document.getElementById('reportSaveNote');
        if (note) {
            note.style.display = saved ? 'none' : 'block';
            note.textContent = saved ? '' : "This session could not be saved, so it won't appear on your dashboard. Check your connection and try another session.";
        }
        await refreshDashboardProfile();
    }
}

// Initialize CodeMirror IDE Experience safely
if (typeof CodeMirror !== 'undefined' && document.getElementById('editorInput')) {
    window.cmEditor = CodeMirror.fromTextArea(document.getElementById('editorInput'), {
        mode: 'python',
        theme: 'eclipse',
        lineNumbers: true,
        indentUnit: 4,
        matchBrackets: true,
        extraKeys: {"Ctrl-Space": "autocomplete"}
    });
    // Instantly generate mesmerizing live code suggestions as the user types
    window.cmEditor.on("inputRead", function(cm, change) {
        if (!cm.state.completionActive && change.text[0].match(/\w/)) {
            CodeMirror.commands.autocomplete(cm, null, {completeSingle: false});
        }
    });
}

document.getElementById('coachingList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-call]');
    if (!btn) return;
    const [kind, ...rest] = btn.dataset.call.split(':');
    const arg = rest.join(':');
    if (kind === 'lesson') askLesson(arg);
    else if (kind === 'practice') launchOA('standard', arg || undefined);
    else if (kind === 'interview') navigateTo('view-setup');
});
