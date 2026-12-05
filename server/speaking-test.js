// ==============================
// The 60-second speaking test — getecholy.com/test
// ==============================
// A free, no-signup "How good is your Spanish, really?" test: Chatto says
// four short real-life lines (café, market, street, small talk), the visitor
// answers out loud (or types), and they get a trip-ready score out of 100
// that's built to be shared. Everything here is public, so every route has
// its own per-IP rate limit to keep the OpenAI bill bounded.
//
// Routes:
//   GET  /test                 the test page, with link-preview tags filled
//                              in from ?s= (score) and ?lang= so a shared
//                              result shows the score card in WhatsApp,
//                              iMessage, X, etc.
//   GET  /test/questions       the four lines, translated (cached per language)
//   POST /test/score           scores the answers
//   POST /test/lead            "email me my results" (optional)
//
// Firestore (only when Firebase Admin is configured):
//   speakingTests/{auto}  { language, score, typed, ref, createdAt } — no
//                         personal data; used for real "higher than X% of
//                         test-takers" figures once there are enough tests
//   testLeads/{auto}      { email, language, score, marketingConsent, ref, createdAt }
//
// Optional environment variables (the results email is skipped without them —
// the same ones the reminder emails use):
//   RESEND_API_KEY, EMAIL_FROM, EMAIL_MAILING_ADDRESS
//   CANONICAL_HOST (e.g. getecholy.com) — used for absolute links/images

const fs = require("fs");
const path = require("path");

const TEST_TASKS = [
    { id: "cafe",   place: "☕ At a café",          line: "Hi there! What can I get you?",                    task: "Order something to drink." },
    { id: "market", place: "🛍️ At a market stall",  line: "Hello! Are you looking for anything?",             task: "Ask how much something costs." },
    { id: "street", place: "🗺️ On the street",      line: "You look a little lost. Can I help you?",          task: "Ask how to get to the train station." },
    { id: "chat",   place: "👋 Meeting someone",    line: "So, where are you from? Is this your first time here?", task: "Say where you're from and one thing about your trip." }
];
const MAX_ANSWER_LEN = 300;
const MIN_PERCENTILE_SAMPLE = 100; // don't show "higher than X%" until it means something

function scoreBand(score) {
    if (score >= 85) return { id: "trip-ready", label: "Trip-ready", blurb: "You could handle most everyday moments on a trip." };
    if (score >= 65) return { id: "getting-by", label: "Getting by", blurb: "You can get your point across — a little practice and you'll sound natural." };
    if (score >= 40) return { id: "survival", label: "Survival mode", blurb: "You've got the basics. A few key phrases would take you a long way." };
    return { id: "starting", label: "Just starting", blurb: "Everyone starts here. A week of short practice makes a big difference." };
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

module.exports = function registerSpeakingTest({ app, getClient, MODEL, REASONING, LANGUAGES, rateLimit, getDb, FieldValue, isNonLatin }) {
    const questionsLimiter = rateLimit({
        windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
        message: { error: "Too many tests started recently. Please wait a few minutes." }
    });
    const scoreLimiter = rateLimit({
        windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false,
        message: { error: "Too many tests scored recently. Please wait a few minutes." }
    });
    const leadLimiter = rateLimit({
        windowMs: 60 * 60 * 1000, limit: 6, standardHeaders: true, legacyHeaders: false,
        message: { error: "Too many emails requested. Please try again later." }
    });

    function openAiReady() {
        return process.env.OPENAI_API_KEY && !process.env.OPENAI_API_KEY.startsWith("YOUR_");
    }
    function siteOrigin(req) {
        const host = (process.env.CANONICAL_HOST || "").trim();
        return host ? `https://${host}` : `${req.protocol}://${req.get("host")}`;
    }
    function cleanRef(v) {
        return typeof v === "string" ? v.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) : "";
    }

    // ---------- GET /test — the page, with link previews ----------
    const TEMPLATE_PATH = path.join(__dirname, "test-page.html");
    let templateCache = null;
    function template() {
        // Re-read while developing locally; cache once deployed.
        if (!templateCache || !process.env.RENDER) templateCache = fs.readFileSync(TEMPLATE_PATH, "utf8");
        return templateCache;
    }
    app.get("/test", (req, res) => {
        const origin = siteOrigin(req);
        const rawScore = parseInt(req.query.s, 10);
        const hasScore = Number.isInteger(rawScore) && rawScore >= 0 && rawScore <= 100;
        const lang = LANGUAGES.includes(req.query.lang) ? req.query.lang : null;
        let title, desc, image;
        if (hasScore) {
            const rounded = Math.round(rawScore / 5) * 5;
            title = `I scored ${rawScore}% on the Echoly ${lang ? lang + " " : ""}speaking test. Can you beat it?`;
            desc = `${scoreBand(rawScore).label}. Talk with Chatto for 60 seconds and get your own trip-ready score. Free, no signup.`;
            image = `${origin}/test-og/score-${rounded}.jpg`;
        } else {
            title = `How good is your ${lang || "speaking"}, really? Free 60-second test | Echoly`;
            desc = "Answer four real-life moments out loud: a café, a market, the street, small talk. Get your trip-ready score in about a minute. Free, no signup.";
            image = `${origin}/test-og/default.jpg`;
        }
        const pageUrl = `${origin}${req.originalUrl}`;
        const html = template()
            .replace(/\{\{OG_TITLE\}\}/g, escapeHtml(title))
            .replace(/\{\{OG_DESC\}\}/g, escapeHtml(desc))
            .replace(/\{\{OG_IMAGE\}\}/g, escapeHtml(image))
            .replace(/\{\{OG_URL\}\}/g, escapeHtml(pageUrl))
            .replace(/\{\{CANONICAL\}\}/g, escapeHtml(`${origin}/test`));
        res.set("Cache-Control", "no-cache");
        res.type("html").send(html);
    });

    // ---------- GET /test/questions ----------
    const questionCache = new Map();   // language -> lines
    const questionInflight = new Map(); // language -> Promise
    const QUESTIONS_SCHEMA = {
        type: "json_schema",
        name: "test_lines",
        strict: true,
        schema: {
            type: "object",
            properties: {
                lines: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: { line: { type: "string" }, romanization: { type: "string" } },
                        required: ["line", "romanization"],
                        additionalProperties: false
                    }
                }
            },
            required: ["lines"],
            additionalProperties: false
        }
    };
    async function translateLines(language) {
        const nonLatin = isNonLatin(language);
        const response = await getClient().responses.create({
            model: MODEL,
            reasoning: REASONING,
            input: [
                { role: "system", content: `Translate each English line into natural, friendly, everyday spoken ${language}, the way a local would actually say it to a tourist. Keep it short and simple. Return exactly ${TEST_TASKS.length} lines in the same order. ${nonLatin ? `"romanization": the line in Latin letters (standard romanization).` : `"romanization": always an empty string.`}` },
                { role: "user", content: TEST_TASKS.map((t, i) => `${i + 1}. ${t.line}`).join("\n") }
            ],
            text: { format: QUESTIONS_SCHEMA }
        });
        const lines = JSON.parse(response.output_text).lines;
        if (!Array.isArray(lines) || lines.length !== TEST_TASKS.length) throw new Error("Wrong number of lines");
        return lines;
    }
    app.get("/test/questions", questionsLimiter, async (req, res) => {
        const language = req.query.language;
        if (!LANGUAGES.includes(language)) return res.status(400).json({ error: "Unsupported language." });
        if (!openAiReady()) return res.status(500).json({ error: "OPENAI_API_KEY is missing." });
        try {
            let lines = questionCache.get(language);
            if (!lines) {
                if (!questionInflight.has(language)) {
                    questionInflight.set(language, translateLines(language).finally(() => questionInflight.delete(language)));
                }
                lines = await questionInflight.get(language);
                questionCache.set(language, lines);
            }
            res.json({
                language,
                questions: TEST_TASKS.map((t, i) => ({
                    id: t.id, place: t.place, task: t.task, translation: t.line,
                    line: lines[i].line, romanization: lines[i].romanization || ""
                }))
            });
        } catch (error) {
            console.error("Test questions failed:", error.message);
            res.status(500).json({ error: "Couldn't load the test just now. Please try again." });
        }
    });

    // ---------- POST /test/score ----------
    const SCORE_SCHEMA = {
        type: "json_schema",
        name: "test_score",
        strict: true,
        schema: {
            type: "object",
            properties: {
                items: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: { points: { type: "integer" }, note: { type: "string" } },
                        required: ["points", "note"],
                        additionalProperties: false
                    }
                },
                strength: { type: "string" },
                fix: {
                    type: "object",
                    properties: {
                        youSaid: { type: "string" },
                        tryThis: { type: "string" },
                        meaning: { type: "string" },
                        why: { type: "string" }
                    },
                    required: ["youSaid", "tryThis", "meaning", "why"],
                    additionalProperties: false
                }
            },
            required: ["items", "strength", "fix"],
            additionalProperties: false
        }
    };
    function buildScorePrompt(language) {
        return `You score a quick ${language} speaking test for a traveller. There were ${TEST_TASKS.length} situations; for each you get what a local said, the task, and what the learner answered. Answers marked (spoken) came from speech recognition, so ignore missing punctuation, capital letters and small transcription slips. Answers marked (typed) were typed.

Score each answer 0-25 on whether it completes the task in understandable ${language}:
- 0: empty, skipped, unrelated, or entirely in another language.
- 1-8: a word or two of ${language}; the task is only partly done.
- 9-15: understandable and the task gets done, but with clear errors or very bare.
- 16-21: clear and appropriate, only minor errors.
- 22-25: natural and polite, like a confident traveller.
Be fair and encouraging but honest — do not inflate.

Return:
- "items": exactly ${TEST_TASKS.length} entries in order, each with "points" and a "note" (English, max 12 words) about that answer.
- "strength": one specific thing they did well (English, max 15 words). If they said almost nothing, praise them for trying.
- "fix": the single most useful improvement. "youSaid": their words (or "(nothing)"); "tryThis": a short, natural ${language} way to do that task${isNonLatin(language) ? ", followed by its romanization in brackets" : ""}; "meaning": its English meaning; "why": one short English sentence on why it's better.`;
    }
    app.post("/test/score", scoreLimiter, async (req, res) => {
        const { language, answers, methods, ref } = req.body || {};
        if (!LANGUAGES.includes(language)) return res.status(400).json({ error: "Unsupported language." });
        if (!Array.isArray(answers) || answers.length !== TEST_TASKS.length) return res.status(400).json({ error: "Answers are missing." });
        const clean = answers.map(a => (typeof a === "string" ? a.trim().slice(0, MAX_ANSWER_LEN) : ""));
        const how = TEST_TASKS.map((_, i) => (Array.isArray(methods) && methods[i] === "typed" ? "typed" : "spoken"));
        if (!openAiReady()) return res.status(500).json({ error: "OPENAI_API_KEY is missing." });

        try {
            const lines = questionCache.get(language) || [];
            const transcript = TEST_TASKS.map((t, i) =>
                `${i + 1}. Local said: "${lines[i] ? lines[i].line : t.line}" (${t.line})\n   Task: ${t.task}\n   Learner (${how[i]}): ${clean[i] ? `"${clean[i]}"` : "(nothing)"}`
            ).join("\n\n");
            let result;
            if (clean.every(a => !a)) {
                result = {
                    items: TEST_TASKS.map(() => ({ points: 0, note: "No answer this time." })),
                    strength: "You took the first step — that's the hardest part.",
                    fix: { youSaid: "(nothing)", tryThis: "", meaning: "", why: "Try saying even one or two words — it all counts." }
                };
            } else {
                const response = await getClient().responses.create({
                    model: MODEL,
                    reasoning: REASONING,
                    input: [
                        { role: "system", content: buildScorePrompt(language) },
                        { role: "user", content: transcript }
                    ],
                    text: { format: SCORE_SCHEMA }
                });
                result = JSON.parse(response.output_text);
            }
            const items = TEST_TASKS.map((t, i) => {
                const it = Array.isArray(result.items) ? result.items[i] : null;
                // Never give points for an empty answer, whatever the model says.
                const points = clean[i] ? Math.max(0, Math.min(25, Math.round(Number(it && it.points) || 0))) : 0;
                return { id: t.id, place: t.place, points, note: (it && it.note) || "" };
            });
            const score = Math.max(0, Math.min(100, items.reduce((s, it) => s + it.points, 0)));
            const band = scoreBand(score);

            let percentile = null;
            const db = getDb();
            if (db) {
                try {
                    await db.collection("speakingTests").add({
                        language, score,
                        typed: how.filter(h => h === "typed").length,
                        ref: cleanRef(ref) || null,
                        createdAt: FieldValue.serverTimestamp()
                    });
                    const col = db.collection("speakingTests");
                    const total = (await col.count().get()).data().count;
                    if (total >= MIN_PERCENTILE_SAMPLE) {
                        const below = (await col.where("score", "<", score).count().get()).data().count;
                        percentile = Math.round((below / total) * 100);
                    }
                } catch (e) {
                    console.error("Couldn't record test score:", e.message);
                }
            }

            res.json({ score, band, items, strength: result.strength || "", fix: result.fix || null, percentile });
        } catch (error) {
            console.error("Test scoring failed:", error);
            res.status(500).json({ error: "Couldn't score your test just now. Please try again." });
        }
    });

    // ---------- POST /test/lead ----------
    async function sendResultsEmail({ to, language, score, band, fix, origin }) {
        const key = process.env.RESEND_API_KEY;
        const from = process.env.EMAIL_FROM;
        const address = process.env.EMAIL_MAILING_ADDRESS;
        if (!key || !from || !address) return false;
        const shareUrl = `${origin}/test?s=${score}&lang=${encodeURIComponent(language)}`;
        const fixHtml = fix && fix.tryThis
            ? `<p style="margin:18px 0 6px;font-weight:700">One thing to try next time</p>
               <p style="margin:0;color:#6b5f6e">You said: ${escapeHtml(fix.youSaid || "")}</p>
               <p style="margin:4px 0;font-size:18px"><b>${escapeHtml(fix.tryThis)}</b></p>
               <p style="margin:0;color:#6b5f6e">${escapeHtml(fix.meaning || "")}${fix.why ? " · " + escapeHtml(fix.why) : ""}</p>`
            : "";
        const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;color:#221825;line-height:1.5">
            <p style="font-size:15px;color:#6b5f6e;margin:0">Your Echoly ${escapeHtml(language)} speaking test</p>
            <p style="font-size:56px;font-weight:800;color:#e85d4c;margin:4px 0">${score}%</p>
            <p style="font-size:20px;font-weight:700;margin:0">${escapeHtml(band.label)}</p>
            <p style="margin:6px 0 0">${escapeHtml(band.blurb)}</p>
            ${fixHtml}
            <p style="margin:24px 0"><a href="${origin}/app.html" style="background:#e85d4c;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:700">Practice with Chatto</a></p>
            <p style="margin:0">Challenge a friend: <a href="${shareUrl}">${escapeHtml(shareUrl)}</a></p>
            <hr style="border:none;border-top:1px solid #eae1e6;margin:24px 0">
            <p style="font-size:12px;color:#6b5f6e">You're getting this because you asked for your test results at getecholy.com. ${escapeHtml(address)}</p>
        </div>`;
        const text = `Your Echoly ${language} speaking test: ${score}% — ${band.label}.\n${band.blurb}\n\n${fix && fix.tryThis ? `Try: ${fix.tryThis} (${fix.meaning})\n\n` : ""}Practice: ${origin}/app.html\nChallenge a friend: ${shareUrl}\n\nYou're getting this because you asked for your test results at getecholy.com. ${address}`;
        const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [to], subject: `Your ${language} speaking score: ${score}%`, html, text })
        });
        if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
        return true;
    }
    app.post("/test/lead", leadLimiter, async (req, res) => {
        const { email, language, score, marketingConsent, ref, fix } = req.body || {};
        const addr = typeof email === "string" ? email.trim().toLowerCase().slice(0, 200) : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(addr)) return res.status(400).json({ error: "That email doesn't look right." });
        if (!LANGUAGES.includes(language)) return res.status(400).json({ error: "Unsupported language." });
        const s = parseInt(score, 10);
        if (!Number.isInteger(s) || s < 0 || s > 100) return res.status(400).json({ error: "Missing score." });
        const safeFix = fix && typeof fix === "object" ? {
            youSaid: String(fix.youSaid || "").slice(0, 300),
            tryThis: String(fix.tryThis || "").slice(0, 300),
            meaning: String(fix.meaning || "").slice(0, 300),
            why: String(fix.why || "").slice(0, 300)
        } : null;
        const db = getDb();
        try {
            if (db) {
                await db.collection("testLeads").add({
                    email: addr, language, score: s,
                    marketingConsent: marketingConsent === true,
                    ref: cleanRef(ref) || null,
                    createdAt: FieldValue.serverTimestamp()
                });
            }
            let sent = false;
            try {
                sent = await sendResultsEmail({ to: addr, language, score: s, band: scoreBand(s), fix: safeFix, origin: siteOrigin(req) });
            } catch (e) {
                console.error("Results email failed:", e.message);
            }
            res.json({ success: true, sent });
        } catch (error) {
            console.error("Saving test lead failed:", error.message);
            res.status(500).json({ error: "Couldn't save that just now. Please try again." });
        }
    });
};
