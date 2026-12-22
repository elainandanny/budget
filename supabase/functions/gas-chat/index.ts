// Supabase Edge Function: gas-chat
// AI chat for the Budget app (finance + gas), powered by Gemini (free tier).
//
// Request body (from index.html → askGasAgent):
//   question  string                       – the new question
//   messages  [{ role: 'user'|'assistant', content }]  – recent conversation (oldest first)
//   context   object                       – pre-computed summaries + relevant transactions
//   entries   object | array               – older app versions send the data here instead
//
// Response: streamed plain text. The answer ends with two machine-readable lines the app
// reads and hides:  SCOPE: …  and  SUGGESTIONS: …
//
// Deploy:  supabase functions deploy gas-chat
// Secrets: GEMINI_API_KEY_1 (and optionally _2, _3) – unchanged from before.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Cheapest/fastest first; falls back on rate limits. The app pre-computes the totals,
// so flash-lite is usually enough.
const MODELS = ["gemini-2.5-flash-lite", "gemini-2.5-flash"];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isTemporary(status: number, text: string) {
  const t = (text || "").toLowerCase();
  return status === 429 || status === 503 || t.includes("resource_exhausted") ||
    t.includes("quota") || t.includes("rate limit") || t.includes("high demand") || t.includes("overloaded");
}

function friendlyErrorMessage(status: number, bodyText: string) {
  if (isTemporary(status, bodyText)) {
    const retryAt = new Date(Date.now() + 60 * 1000);
    const retryStr = retryAt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
    return `Your AI limit has been reached. Please try again at ${retryStr}.`;
  }
  return "I could not answer that right now. Please try again.";
}

function systemInstruction(meta: Record<string, unknown> | undefined) {
  const today = meta?.today ?? new Date().toISOString().slice(0, 10);
  const weekday = meta?.weekday ? ` (${meta.weekday})` : "";
  const showing = meta?.showing ?? "all spending";
  return `You are the assistant inside the user's personal budget app, which tracks spending (with individual receipt items), returns, budgets, income, subscriptions, savings goals and gas fill-ups.
Answer questions about the user's own money using ONLY the DATA in the latest message. Today is ${today}${weekday}.

HOW TO READ THE DATA
- summaries.months are computed by the app with the same math the app shows on screen. Use them for totals instead of adding up transactions yourself. The current month is partial ("partial": through today).
- For "this month so far vs last month", compare with summaries.this_month_vs_same_point_last_month, not with all of last month.
- spent_all includes everything. spent_discretionary leaves out meta.excluded_from_discretionary (fixed costs such as rent). The app is currently showing "${showing}" — use that basis for "how much did I spend" questions unless the user asks otherwise, and say which basis you used in a few words.
- transactions.rows only covers transactions.window (plus any store or item the question names). Use rows for details inside that window; for anything outside it use the monthly, store and item summaries.
- Negative totals are returns or price matches and reduce spending.
- Pre-computed numbers are exact: copy them as-is. Only count or add up rows yourself when no pre-computed number answers the question, and then only rows inside the requested dates — double-check the dates of every row you use.
- For gas by month (fill-ups, gallons, spend, price per gallon, MPG) use gas.by_month. gas.fillups_in_window lists the individual fill-ups for the question's dates.
- Gas fill-ups are ALREADY counted in the monthly spending totals as category "Gas". Never add them twice.
- items lists each item's recent purchases with store, date and pre-tax unit price (weighed items show a price per lb or oz). Use it for price questions: where something is cheapest, how a price changed, how often it's bought.
- meta.monthly_limit and meta.this_month_on_pace_spend tell you if the user is on track; meta.category_budgets are per-category limits.
- Never invent or estimate numbers that aren't in the data. If the data can't answer, say what's missing in one short sentence and suggest what to track.

HOW TO ANSWER (the app shows this on a phone)
- First line: the direct answer, with the key number in **bold**.
- Then at most 3 short lines, or up to 5 bullets starting with "- ", with the supporting numbers. No headings, no tables, no code blocks.
- Money as $1,234.56. Round percentages to whole numbers. Use month names ("December"), not "2026-12".
- If a suggestion is useful, add one specific line starting with "Tip:" based on their data (e.g. a cheaper store for an item they buy often). No generic advice.
- Friendly and plain. No filler like "Great question" or "Based on the data provided".
- Answer follow-ups in light of the earlier conversation.

ALWAYS end with exactly these two lines (the app reads and hides them):
SCOPE: start=YYYY-MM-DD; end=YYYY-MM-DD; category=<category id from meta.category_ids, or none>; store=<exact store name, or none>
SUGGESTIONS: <question 1> | <question 2> | <question 3>
SCOPE is the date range (and category/store, if the answer is about one) of the transactions your answer is based on. SUGGESTIONS are three short follow-up questions (under 60 characters) that this data can answer.`;
}

type Msg = { role?: string; content?: string };

function buildContents(messages: Msg[], data: unknown, question: string) {
  // Earlier turns as real conversation turns (data is only attached to the latest one)
  const turns = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.content === "string" && m.content.trim() && m.content !== "...")
    .slice(-8)
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content!.slice(0, 2000) }],
    }));
  // Gemini needs the conversation to start with a user turn and alternate roles
  while (turns.length && turns[0].role !== "user") turns.shift();
  const merged: typeof turns = [];
  for (const t of turns) {
    const last = merged[merged.length - 1];
    if (last && last.role === t.role) last.parts[0].text += "\n\n" + t.parts[0].text;
    else merged.push(t);
  }
  if (merged.length && merged[merged.length - 1].role === "user") merged.pop(); // the new question goes last
  merged.push({
    role: "user",
    parts: [{ text: `DATA (JSON):\n${JSON.stringify(data)}\n\nQUESTION:\n${question}` }],
  });
  return merged;
}

async function callGemini(model: string, apiKey: string, body: unknown) {
  // alt=sse gives one JSON object per "data:" line, which streams reliably
  return await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const apiKeys = [
      Deno.env.get("GEMINI_API_KEY_1"),
      Deno.env.get("GEMINI_API_KEY_2"),
      Deno.env.get("GEMINI_API_KEY_3"),
    ].filter(Boolean) as string[];
    if (!apiKeys.length) return json({ error: "AI is not configured yet. Please try again later." }, 500);

    const { question = "", messages = [], context, entries = [] } = await req.json();
    if (!String(question).trim()) return json({ error: "Ask a question first." }, 400);
    const data = context ?? entries; // older app versions send everything as `entries`
    const meta = (data && typeof data === "object" && !Array.isArray(data)) ? (data as { meta?: Record<string, unknown> }).meta : undefined;

    const body = {
      systemInstruction: { parts: [{ text: systemInstruction(meta) }] },
      contents: buildContents(messages, data, String(question)),
      generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
    };

    let geminiResponse: Response | null = null;
    let lastErrorText = "";
    let lastStatus = 500;

    outer: for (const apiKey of apiKeys) {
      for (const model of MODELS) {
        const res = await callGemini(model, apiKey, body);
        if (res.ok && res.body) { geminiResponse = res; break outer; }
        lastStatus = res.status;
        lastErrorText = await res.text().catch(() => "");
        console.error(`gemini ${model} failed`, res.status, lastErrorText.slice(0, 300));
        if (!isTemporary(res.status, lastErrorText)) break; // a real error: try the next key, not the next model
      }
    }

    if (!geminiResponse?.body) return json({ error: friendlyErrorMessage(lastStatus, lastErrorText) }, lastStatus);

    const stream = new ReadableStream({
      async start(controller) {
        const reader = geminiResponse!.body!.getReader();
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        let buffer = "";
        const handleLine = (line: string) => {
          if (!line.startsWith("data:")) return;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") return;
          try {
            const obj = JSON.parse(payload);
            const parts = obj?.candidates?.[0]?.content?.parts ?? [];
            const text = parts.map((p: { text?: string }) => p.text ?? "").join("");
            if (text) controller.enqueue(encoder.encode(text));
          } catch { /* ignore keep-alives / partial lines */ }
        };
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              handleLine(buffer.slice(0, nl).replace(/\r$/, ""));
              buffer = buffer.slice(nl + 1);
            }
          }
          if (buffer) handleLine(buffer);
        } catch {
          controller.enqueue(encoder.encode("\n\nThe AI response was interrupted. Please try again."));
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" },
    });
  } catch (err) {
    console.error("gas-chat error", err);
    return json({ error: "I could not answer that right now. Please try again." }, 500);
  }
});
