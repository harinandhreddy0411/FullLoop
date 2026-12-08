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

async function authUser(admin, userToken) {
  if (!userToken) return null;
  const { data: { user }, error } = await admin.auth.getUser(userToken);
  return error || !user ? null : user;
}

const LESSON_SYSTEM = `You write study lessons for software engineering interview preparation.
Only cover computer science, software engineering, system design, coding interview technique, or behavioral interview preparation. If the request is about anything else, reply with exactly OFFTOPIC and nothing more.
Write in Markdown. Structure: a short intuition first, then the core idea step by step, then a worked example, then complexity or tradeoffs where relevant, then common interview mistakes, then 3 practice prompts. For algorithms include clean Python code in fenced blocks. Be accurate and concrete. Do not mention that you are an AI.`;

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
      try {
        return json(await llm(system, messages, maxTokens, payload?.geminiModel));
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

      const { data: hit } = await admin.from("lessons").select("title, body").eq("key", key).maybeSingle();
      if (hit) return json({ title: hit.title, body: hit.body, cached: true });

      const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const { count } = await admin
        .from("lessons")
        .select("key", { count: "exact", head: true })
        .eq("created_by", user.id)
        .gte("created_at", since);
      if ((count || 0) >= LESSONS_PER_DAY) {
        return json({ error: `You have used your ${LESSONS_PER_DAY} new lessons for today. Lessons other people have already generated still open instantly.` }, 429);
      }

      let out;
      try {
        out = await llm(LESSON_SYSTEM, [{ role: "user", content: `Write a lesson on: ${topic}` }], 2500, payload?.geminiModel);
      } catch (e) {
        return json({ error: e.message }, e.status || 502);
      }
      const body = out.text.trim();
      if (body.startsWith("OFFTOPIC")) return json({ error: "That topic is outside interview preparation. Try a data structure, algorithm, system design or behavioral topic." }, 400);

      await admin.from("lessons").insert({ key, title: topic, body, created_by: user.id });
      return json({ title: topic, body, cached: false });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
