# FullLoop

Interview prep that closes the loop: learn a topic, practise it against hidden test cases, then sit a live mock interview that adapts to what you say. Your scores feed a dashboard that tells you what to do next.

Live site: https://harinandhreddy0411.github.io/Novus-AI-Interview-Simulator/

Screenshots below use sample data from a local test harness, not real users.

![Dashboard](docs/screenshots/dashboard.png)

## What it does

- **Live mock interview.** An interviewer asks a seeded problem, reads your spoken answer and your scratchpad, and follows up for up to 10 turns. One grading call scores correctness, depth and structure.
- **Inferred confidence.** There is no self-rating. Confidence comes from hedge words, filler rate, response latency, long pauses and camera composure.
- **Coding tests.** A real editor (CodeMirror) with 10 languages, run against hidden test cases. Grading happens on the server, so expected outputs never reach the browser.
- **Lessons library.** Ask for a lesson on any topic. Lessons are grounded in a Wikipedia extract plus a curated, link-checked list of free resources, cached for everyone and saved to your account.
- **Dashboard.** Readiness, technical, communication and confidence scores, strongest and weakest topics, a progress chart that merges interviews and coding tests, and next steps with one-click actions.
- **Daily streak and daily problem.** One fixed problem per day for everyone, and a streak that counts any session.
- **First-run guide.** New accounts see three steps instead of an empty dashboard.

<p>
<img src="docs/screenshots/interview.png" width="48%" alt="Live interview">
<img src="docs/screenshots/report.png" width="48%" alt="Interview report">
</p>

<img src="docs/screenshots/dashboard-mobile.png" width="300" alt="Phone layout">

## Architecture

```
Browser (static site on GitHub Pages)
  index.html, styles.css, app.js, scoring.js, fer.js
        |
        |  Supabase JS (anon key, row level security)
        v
Supabase
  Postgres: sessions, questions, question_tests, lessons, user_lessons, ai_usage
  View: student_intelligence_profile
  Edge Function: gemini-proxy
        |-- chat        interviewer turns (Groq first, Gemini fallback)
        |-- lesson      grounded lesson generation, cached globally
        |-- grade_oa    runs hidden tests through Wandbox, saves the session
        |-- save_session
```

Design decisions worth knowing:

- API keys for Groq and Gemini live only in Edge Function secrets. The browser never sees them.
- Hidden tests are stored in `question_tests`, which has no public policy. The public `questions` table keeps two sample tests.
- Every AI call is rate limited per user per day (`ai_usage`).
- A GitHub Actions workflow pings the database daily so the free tier project does not pause.

## Tech stack

Vanilla JS (ES modules), Chart.js, CodeMirror 5, MediaPipe and TensorFlow.js for face and focus signals, Supabase (Postgres, Auth, Edge Functions on Deno), Groq and Gemini free tiers, Wandbox for code execution, Pyodide as a Python fallback.

## Set it up yourself

1. Create a Supabase project and put its URL and anon key in the two constants near the top of `app.js`. The anon key is public by design.
2. In the SQL editor, run in this order: your base schema, `fix_profile_view.sql`, `create_lessons_table.sql`, `create_usage_table.sql`, `secure_questions.sql`.
3. Create an Edge Function named `gemini-proxy` and paste in `supabase/functions/gemini-proxy/index.ts`.
4. Add Edge Function secrets: `GROQ_API_KEY`, `GEMINI_API_KEY`. Optional: `CHAT_PER_DAY` (default 60) and `GRADES_PER_DAY` (default 40). The lesson limit of 8 new lessons a day is a constant in `index.ts`.
5. Seed questions with the separate question pipeline, which drafts problems with an LLM, generates and cross-checks test cases, and inserts only the verified ones.
6. Serve the folder with any static host. For GitHub Pages, enable Pages on the main branch.
7. For the keep-alive, add repository secrets `SUPABASE_URL` and `SUPABASE_ANON_KEY`.

Run locally with `npx serve .` and open the printed address.

## Limits you should know about

- Free tiers: Groq and Gemini have daily quotas, so heavy use will hit the per-user caps or provider limits.
- Code runs on Wandbox, a free public service. If it is down, Python and JavaScript fall back to in-browser runners, other languages do not.
- Interview scores are computed in the browser. That is fine for personal practice but not for a public leaderboard.
- Question coverage is thin at the hard end. Most topics have few hard problems.

## Repository layout

```
index.html, styles.css, app.js, scoring.js, fer.js
supabase/functions/gemini-proxy/index.ts
*.sql
.github/workflows/keepalive.yml
docs/screenshots/
```
