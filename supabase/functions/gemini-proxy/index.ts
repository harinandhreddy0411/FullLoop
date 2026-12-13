// @ts-nocheck
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const LESSONS_PER_DAY = 8;
const CHAT_PER_DAY = Number(Deno.env.get("CHAT_PER_DAY")) || 60;

const GROQ_PREFERRED = ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "llama-3.1-8b-instant", "openai/gpt-oss-20b"];

let groqModels = { list: null, at: 0 };
let geminiModels = { list: null, at: 0 };

async function listGroqModels(key) {
  if (groqModels.list && Date.now() - groqModels.at < 3600 * 1000) return groqModels.list;
  const res = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) return { error: res.status };
  const data = await res.json();
  const ids = (data.data || []).map((m) => m.id);
  groqModels = { list: ids, at: Date.now() };
  return ids;
}

async function listGeminiModels(key) {
  if (geminiModels.list && Date.now() - geminiModels.at < 3600 * 1000) return geminiModels.list;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=200`);
  const data = await res.json();
  const usable = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name)
    .filter((n) => /flash/.test(n) && !/(image|tts|live|embedding|thinking|exp|audio|robotics|computer|omni|preview)/.test(n));
  usable.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const ordered = [...usable.filter((n) => !/lite/.test(n)), ...usable.filter((n) => /lite/.test(n))];
  geminiModels = { list: ordered, at: Date.now() };
  return ordered;
}

async function callGemini(key, model, system, messages, maxTokens) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${key}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.6 },
      }),
    }
  );
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
  return { ok: res.ok && !!text, status: res.status, text, message: data.error?.message || "" };
}

async function llm(system, messages, maxTokens, geminiModel) {
  const groqKey = Deno.env.get("GROQ_API_KEY");
  const problems = [];

  if (groqKey) {
    const ids = await listGroqModels(groqKey);
    if (ids.error) {
      problems.push(`groq key rejected (status ${ids.error})`);
    } else {
      const envModel = Deno.env.get("GROQ_MODEL");
      const candidates = [envModel, ...GROQ_PREFERRED].filter((m, i, arr) => m && ids.includes(m) && arr.indexOf(m) === i);
      if (candidates.length === 0) candidates.push(...ids.filter((id) => !/(whisper|guard|tts|orpheus|embed)/.test(id)).slice(0, 2));
      for (const model of candidates.slice(0, 3)) {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${groqKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.6,
            max_tokens: maxTokens,
            messages: [{ role: "system", content: system }, ...messages],
          }),
        });
        if (res.ok) {
          const data = await res.json();
          const text = data.choices?.[0]?.message?.content;
          if (text) return { text, provider: "groq" };
        }
        const body = await res.text().catch(() => "");
        problems.push(`groq ${model} ${res.status}: ${body.slice(0, 140)}`);
      }
    }
  } else {
    problems.push("GROQ_API_KEY is not set");
  }

  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  if (!geminiKey) throw Object.assign(new Error(`No AI provider worked. ${problems.join(" | ")}`), { status: 503 });

  const tried = [];
  const models = [geminiModel, ...(await listGeminiModels(geminiKey))].filter((m, i, arr) => m && arr.indexOf(m) === i).slice(0, 3);
  let lastStatus = 502;
  for (const model of models) {
    const out = await callGemini(geminiKey, model, system, messages, maxTokens);
    if (out.ok) return { text: out.text, provider: "gemini" };
    lastStatus = out.status;
    tried.push(`${model} ${out.status}`);
    if (out.status !== 429 && out.status !== 404) break;
  }
  const quota = lastStatus === 429;
  const msg = quota
    ? "The free AI quota is used up for now. Try again later."
    : "The AI service could not answer right now.";
  throw Object.assign(new Error(`${msg} Details: ${problems.join(" | ")}; gemini ${tried.join(", ")}`), { status: quota ? 429 : 502 });
}

const WB_LANGS = {
  python: { language: "Python", name: /^cpython-3/ },
  javascript: { language: "JavaScript", name: /^nodejs-/ },
  java: { language: "Java", name: /^openjdk-/ },
  cpp: { language: "C++", name: /^gcc-\d[\d.]*$/ },
  c: { language: "C", name: /^gcc-[\d.]+-c$/ },
  csharp: { language: "C#", name: /./ },
  go: { language: "Go", name: /^go-/ },
  rust: { language: "Rust", name: /^rust-/ },
  ruby: { language: "Ruby", name: /^ruby-/ },
  typescript: { language: "TypeScript", name: /^typescript-/ },
};
const GRADES_PER_DAY = Number(Deno.env.get("GRADES_PER_DAY")) || 40;
const GRADE_CONCURRENCY = 3;

let wbCache = { map: null, at: 0 };

async function wandboxCompilers() {
  if (wbCache.map && Date.now() - wbCache.at < 3600 * 1000) return wbCache.map;
  const res = await fetch("https://wandbox.org/api/list.json", { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Wandbox list error ${res.status}`);
  const list = await res.json();
  const map = {};
  for (const [key, cfg] of Object.entries(WB_LANGS)) {
    const options = list.filter((c) => c.language === cfg.language && !/head|trunk|master/i.test(c.name));
    const preferred = options.filter((c) => cfg.name.test(c.name));
    const pool = (preferred.length ? preferred : options).map((c) => c.name);
    pool.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (pool[0]) map[key] = pool[0];
  }
  wbCache = { map, at: Date.now() };
  return map;
}

async function runOnWandbox(compiler, code, stdin) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch("https://wandbox.org/api/compile.json", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ compiler, code, stdin }),
        signal: AbortSignal.timeout(25000),
      });
      if (res.ok) {
        const r = await res.json();
        return { ok: true, stdout: r.program_output || "", stderr: r.program_error || "", compileError: r.compiler_error || "", status: String(r.status ?? "0") };
      }
      if (res.status < 500 && res.status !== 429) return { ok: false };
    } catch {
      /* retry once */
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return { ok: false };
}

const norm = (t) => String(t ?? "").replace(/\r\n/g, "\n").trim();

async function gradeSubmission(admin, user, payload) {
  const language = String(payload?.language || "");
  const code = String(payload?.code || "");
  const questionId = String(payload?.questionId ?? "");
  if (!WB_LANGS[language]) return { status: 400, body: { error: "Unsupported language." } };
  if (code.trim().length < 5 || code.length > 30000) return { status: 400, body: { error: "Write your solution first." } };

  const day = new Date().toISOString().slice(0, 10);
  const { data: u } = await admin.from("ai_usage").select("count").eq("user_id", user.id).eq("day", day).eq("kind", "grade").maybeSingle();
  const used = u?.count ?? 0;
  if (used >= GRADES_PER_DAY) return { status: 429, body: { error: `You have used your ${GRADES_PER_DAY} graded submissions for today.` } };

  const { data: q } = await admin.from("questions").select("id, topic, test_cases").eq("id", questionId).maybeSingle();
  if (!q) return { status: 404, body: { error: "Question not found." } };
  const { data: t } = await admin.from("question_tests").select("test_cases").eq("question_id", questionId).maybeSingle();
  const tests = (t?.test_cases || q.test_cases || []).filter((x) => x && x.input !== undefined);
  if (!tests.length) return { status: 422, body: { error: "This question has no tests." } };

  let compiler;
  try {
    compiler = (await wandboxCompilers())[language];
  } catch (e) {
    return { status: 503, body: { error: "The code runner is not reachable right now. Nothing was saved. Try again in a minute." } };
  }
  if (!compiler) return { status: 400, body: { error: "That language is not available right now." } };

  const results = new Array(tests.length);
  let compileError = "";
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= tests.length || compileError) return;
      const test = tests[i];
      const expected = test.expected_output ?? test.expected ?? test.output;
      const r = await runOnWandbox(compiler, code, String(test.input));
      if (!r.ok) { results[i] = { verdict: "unavailable" }; continue; }
      if (r.compileError && r.status !== "0") { compileError = r.compileError; return; }
      if (r.status !== "0") { results[i] = { verdict: "runtime error", detail: (r.stderr || "").slice(0, 300) }; continue; }
      results[i] = { verdict: norm(r.stdout) === norm(expected) ? "pass" : "wrong answer" };
    }
  }
  await Promise.all(Array.from({ length: GRADE_CONCURRENCY }, worker));

  if (compileError) return { status: 200, body: { compileError: compileError.slice(0, 1500), passed: 0, total: tests.length, score: 0, saved: false } };

  const unavailable = results.filter((r) => !r || r.verdict === "unavailable").length;
  if (unavailable * 2 >= tests.length) {
    return { status: 503, body: { error: "The code runner was too busy to grade this. Nothing was saved. Try again in a minute." } };
  }

  const passed = results.filter((r) => r?.verdict === "pass").length;
  const score = Math.round((passed / tests.length) * 100);

  await admin.from("ai_usage").upsert({ user_id: user.id, day, kind: "grade", count: used + 1 }, { onConflict: "user_id,day,kind" });
  const { error } = await admin.from("sessions").insert({
    user_id: user.id,
    role: "oa",
    overall_score: score,
    composites: null,
    topic_scores: { [q.topic]: score },
    answers: [],
    activity_type: "oa",
    created_at: new Date().toISOString(),
  });

  return {
    status: 200,
    body: {
      passed,
      total: tests.length,
      score,
      saved: !error,
      results: results.map((r, i) => ({ n: i + 1, verdict: r?.verdict || "unavailable", detail: r?.detail || undefined })),
    },
  };
}

async function chatUsed(admin, userId) {
  const day = new Date().toISOString().slice(0, 10);
  const { data } = await admin.from("ai_usage").select("count").eq("user_id", userId).eq("day", day).eq("kind", "chat").maybeSingle();
  return { day, used: data?.count ?? 0 };
}

async function chatCount(admin, userId, day, used) {
  await admin.from("ai_usage").upsert({ user_id: userId, day, kind: "chat", count: used + 1 }, { onConflict: "user_id,day,kind" });
}

async function authUser(admin, userToken) {
  if (!userToken) return null;
  const { data: { user }, error } = await admin.auth.getUser(userToken);
  return error || !user ? null : user;
}

const UA = { "User-Agent": "FullLoop/1.0 (interview preparation app)" };

const CATALOG = [
  { re: /dijkstra|shortest path/i, items: [["Dijkstra's algorithm on CP-Algorithms", "https://cp-algorithms.com/graph/dijkstra.html"], ["Shortest path visualizer on VisuAlgo", "https://visualgo.net/en/sssp"]] },
  { re: /\bbfs\b|breadth.?first/i, items: [["Breadth-first search on CP-Algorithms", "https://cp-algorithms.com/graph/breadth-first-search.html"], ["Graph visualizer on VisuAlgo", "https://visualgo.net/en/graphds"]] },
  { re: /\bdfs\b|depth.?first/i, items: [["Depth-first search on CP-Algorithms", "https://cp-algorithms.com/graph/depth-first-search.html"], ["Graph visualizer on VisuAlgo", "https://visualgo.net/en/graphds"]] },
  { re: /graph/i, items: [["Graph visualizer on VisuAlgo", "https://visualgo.net/en/graphds"], ["Graph algorithms on CP-Algorithms", "https://cp-algorithms.com/graph/breadth-first-search.html"]] },
  { re: /dynamic programming|\bdp\b|knapsack|memoization/i, items: [["Introduction to dynamic programming on CP-Algorithms", "https://cp-algorithms.com/dynamic_programming/intro-to-dp.html"]] },
  { re: /segment tree/i, items: [["Segment tree on CP-Algorithms", "https://cp-algorithms.com/data_structures/segment_tree.html"], ["Segment tree visualizer on VisuAlgo", "https://visualgo.net/en/segmenttree"]] },
  { re: /fenwick|binary indexed/i, items: [["Fenwick tree on CP-Algorithms", "https://cp-algorithms.com/data_structures/fenwick.html"]] },
  { re: /union.?find|disjoint set|\bdsu\b/i, items: [["Disjoint set union on CP-Algorithms", "https://cp-algorithms.com/data_structures/disjoint_set_union.html"], ["Union-find visualizer on VisuAlgo", "https://visualgo.net/en/ufds"]] },
  { re: /binary search/i, items: [["Binary search on CP-Algorithms", "https://cp-algorithms.com/num_methods/binary_search.html"]] },
  { re: /kmp|prefix function|string match/i, items: [["Prefix function and KMP on CP-Algorithms", "https://cp-algorithms.com/string/prefix-function.html"]] },
  { re: /hash/i, items: [["Hash table visualizer on VisuAlgo", "https://visualgo.net/en/hashtable"]] },
  { re: /\btree\b|\bbst\b|binary tree/i, items: [["Binary search tree visualizer on VisuAlgo", "https://visualgo.net/en/bst"]] },
  { re: /heap|priority queue/i, items: [["Heap visualizer on VisuAlgo", "https://visualgo.net/en/heap"]] },
  { re: /sort/i, items: [["Sorting visualizer on VisuAlgo", "https://visualgo.net/en/sorting"]] },
  { re: /linked list/i, items: [["Linked list visualizer on VisuAlgo", "https://visualgo.net/en/list"]] },
  { re: /big.?o|complexity/i, items: [["Big-O cheat sheet", "https://www.bigocheatsheet.com/"]] },
  { re: /system design|design a |design an |scalab|load balanc|caching|sharding|consistent hashing|rate limit|cap theorem|microservice/i, items: [["System design primer on GitHub", "https://github.com/donnemartin/system-design-primer"]] },
  { re: /behavio|star method|tell me about|conflict|leadership|strength|weakness/i, items: [["Behavioral interview guide, Tech Interview Handbook", "https://www.techinterviewhandbook.org/behavioral-interview/"]] },
];
const GENERAL_DSA = [["NeetCode roadmap", "https://neetcode.io/roadmap"], ["CP-Algorithms", "https://cp-algorithms.com/"]];
const SOFT = /behavio|star method|tell me about|conflict|leadership|strength|weakness|resume|salary/i;

async function wikiSource(topic) {
  try {
    const sres = await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(topic)}&srlimit=1&format=json`, { headers: UA, signal: AbortSignal.timeout(5000) });
    const title = (await sres.json()).query?.search?.[0]?.title;
    if (!title) return null;
    const eres = await fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=plain&exchars=9000&titles=${encodeURIComponent(title)}&format=json`, { headers: UA, signal: AbortSignal.timeout(5000) });
    const page = Object.values((await eres.json()).query?.pages || {})[0];
    const text = (page?.extract || "").trim();
    if (text.length < 400) return null;
    return { title, text, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}` };
  } catch {
    return null;
  }
}

async function linkAlive(url) {
  try {
    const r = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(4000) });
    r.body?.cancel();
    return r.status !== 404 && r.status !== 410 && r.status < 500;
  } catch {
    return false;
  }
}

async function curatedSources(topic) {
  const seen = new Set();
  let items = [];
  for (const c of CATALOG) {
    if (c.re.test(topic)) for (const it of c.items) if (!seen.has(it[1])) { seen.add(it[1]); items.push(it); }
  }
  if (items.length === 0 && !SOFT.test(topic)) items = GENERAL_DSA;
  const checks = await Promise.all(items.map((it) => linkAlive(it[1])));
  return items.filter((_, i) => checks[i]).map(([title, url]) => ({ title, url }));
}

const LESSON_SYSTEM = `You write study lessons for software engineering interview preparation, for students.
Only cover computer science, software engineering, system design, coding interview technique, or behavioral interview preparation. If the request is about anything else, reply with exactly OFFTOPIC and nothing more.
When a SOURCE is provided, take every fact from it and do not contradict it. Do not invent facts, numbers, benchmarks, company names or links. Never write URLs; sources are listed separately by the app.
Write thorough Markdown of roughly 900 to 1400 words with this structure: 1) what it is and why interviewers care, 2) the core idea explained step by step with a small concrete example, 3) how to recognise problems that need it, 4) a worked example, with clean Python code in fenced blocks for algorithms, 5) time and space complexity or tradeoffs, 6) common mistakes, 7) three practice prompts of increasing difficulty. Be accurate and concrete. Do not mention that you are an AI.`;

async function saveToLibrary(admin, userId, key) {
  const { error } = await admin.from("user_lessons").upsert({ user_id: userId, key }, { onConflict: "user_id,key" });
  if (error) console.error("saveToLibrary failed:", error.message);
  return error ? error.message : null;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const { action, payload, userToken } = await req.json();

    if (action === "gemini") {
      const key = Deno.env.get("GEMINI_API_KEY");
      if (!key) throw new Error("GEMINI_API_KEY not set in Edge Function secrets.");
      const { model, prompt } = payload;
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      return json(await res.json(), res.status);
    }

    if (action === "discover_models") {
      const key = Deno.env.get("GEMINI_API_KEY");
      if (!key) throw new Error("GEMINI_API_KEY not set in Edge Function secrets.");
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}`);
      return json(await res.json(), res.status);
    }

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    if (action === "save_session") {
      const user = await authUser(admin, userToken);
      if (!user) return json({ error: "Unauthorized" }, 401);
      const { role, overall, composites, topic_scores, answers, activity_type } = payload;
      if (activity_type === "oa") return json({ error: "Coding test scores are recorded by the grader only." }, 403);
      const { error } = await admin.from("sessions").insert({
        user_id: user.id,
        role,
        overall_score: overall,
        composites,
        topic_scores,
        answers,
        activity_type: activity_type || "interview",
        created_at: new Date().toISOString(),
      });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "grade_oa") {
      const user = await authUser(admin, userToken);
      if (!user) return json({ error: "Unauthorized" }, 401);
      const out = await gradeSubmission(admin, user, payload);
      return json(out.body, out.status);
    }

    if (action === "chat") {
      const user = await authUser(admin, userToken);
      if (!user) return json({ error: "Unauthorized" }, 401);
      const system = String(payload?.system || "").slice(0, 8000);
      const messages = (Array.isArray(payload?.messages) ? payload.messages : [])
        .slice(-40)
        .map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: String(m.content || "").slice(0, 6000),
        }));
      if (!system || messages.length === 0) return json({ error: "Bad request" }, 400);
      const maxTokens = Math.min(Number(payload?.maxTokens) || 400, 1200);
      const { day, used } = await chatUsed(admin, user.id);
      if (used >= CHAT_PER_DAY) {
        return json({ error: `You have used your ${CHAT_PER_DAY} interview AI calls for today. The limit resets at 5:30 AM IST.` }, 429);
      }
      try {
        const out = await llm(system, messages, maxTokens, payload?.geminiModel);
        await chatCount(admin, user.id, day, used);
        return json(out);
      } catch (e) {
        return json({ error: e.message }, e.status || 502);
      }
    }

    if (action === "lesson") {
      const user = await authUser(admin, userToken);
      if (!user) return json({ error: "Unauthorized" }, 401);
      const topic = String(payload?.topic || "").trim().slice(0, 120);
      if (topic.length < 3) return json({ error: "Type a topic first." }, 400);
      const key = topic.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

      const { data: hit } = await admin.from("lessons").select("title, body, sources").eq("key", key).maybeSingle();
      if (hit) {
        const saveError = await saveToLibrary(admin, user.id, key);
        return json({ key, title: hit.title, body: hit.body, sources: hit.sources || [], cached: true, saved: !saveError, saveError });
      }

      const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const { count } = await admin
        .from("lessons")
        .select("key", { count: "exact", head: true })
        .eq("created_by", user.id)
        .gte("created_at", since);
      if ((count || 0) >= LESSONS_PER_DAY) {
        return json({ error: `You have used your ${LESSONS_PER_DAY} new lessons for today. Lessons other people have already generated still open instantly.` }, 429);
      }

      const [wiki, curated] = await Promise.all([SOFT.test(topic) ? Promise.resolve(null) : wikiSource(topic), curatedSources(topic)]);
      const userMsg = wiki
        ? `Topic: ${topic}\n\nSOURCE (Wikipedia article "${wiki.title}"):\n${wiki.text}`
        : `Topic: ${topic}\n\nNo source text is available. Stick to well-established facts and say so briefly if you are unsure of a detail.`;

      let out;
      try {
        out = await llm(LESSON_SYSTEM, [{ role: "user", content: userMsg }], 3000, payload?.geminiModel);
      } catch (e) {
        return json({ error: e.message }, e.status || 502);
      }
      const body = out.text.trim();
      if (body.startsWith("OFFTOPIC")) return json({ error: "That topic is outside interview preparation. Try a data structure, algorithm, system design or behavioral topic." }, 400);

      const sources = [...curated, ...(wiki ? [{ title: `${wiki.title} on Wikipedia`, url: wiki.url }] : [])];
      await admin.from("lessons").insert({ key, title: topic, body, sources, created_by: user.id });
      const saveError = await saveToLibrary(admin, user.id, key);
      return json({ key, title: topic, body, sources, cached: false, saved: !saveError, saveError });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
