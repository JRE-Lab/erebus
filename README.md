# EREBUS

EREBUS turns questions about world events into a tree of forecasts, checks each one against the news, and keeps score of how often it was right.

![EREBUS showing a forecast about AI data centers and the forecasts that branch from it](docs/images/forecast-tree.png)

*Real screenshot. EREBUS wrote these forecasts itself while running from June to October 2026.*

## Why it matters

It is easy to get a language model to make confident predictions. It is hard to find out whether they were any good. EREBUS writes down each forecast with a deadline and a test for what would prove it true, then grades it later. The scoring is the point of the project.

## What I learned by running it

I ran it on my own server and then checked its results. The database held 2,756 forecasts and about 161,000 news items.

**It is not a good forecaster yet.** 365 forecasts were graded, but only 19 of them had been made before their own deadline. The model did not know today's date and kept writing deadlines that had already passed. On those 19, the average error score (Brier score) was 0.37. Always answering "50%" would score 0.25, and lower is better.

Finding that led to these fixes, all in this repository:

- **Deadlines must be in the future.** The code enforces it, not just the prompt.
- **Forecasts must be checkable.** Vague wording like "may rise" or "tensions escalate" is refused before it is saved.
- **Forecasts freeze at their deadline.** Later news can no longer improve an old score. That leak had made the results look better than they were.
- **The judge sees dates.** It must decide whether something happened by the deadline, not whether it ever happened.
- **Headline scores leave out anything that was never a real forecast.**

There is not enough new data yet to say whether these fixes improved accuracy.

## How it works

1. You ask a question, or EREBUS suggests one from the news.
2. A model writes a forecast: the outcome, a deadline, what would confirm it and what would refute it.
3. Each forecast can branch into what might follow from it.
4. News feeds come in. A model judges whether each story supports or weakens a forecast, and the probability moves.
5. At the deadline the forecast is graded against dated evidence.

Other parts:

- **Shadow Board:** looks for deception. Who benefits, what is the counter-story, what might be a distraction?
- **Competing hypotheses:** weighs rival explanations instead of defending one.
- **Loom:** groups news stories and tracks how they spread between outlets.
- **Spending limit:** every model call passes through one daily budget. If the budget cannot be read, calls stop.

| Folder | What is in it |
|---|---|
| `apps/web` | Next.js site and Hono API |
| `apps/worker` | Scheduled background work |
| `packages/core` | Forecast tree, scoring, calibration, grading |
| `packages/agents` | Claude and OpenAI calls, prompts |
| `packages/shadowboard`, `packages/gametheory` | Deception and strategy analysis |
| `packages/ingest`, `packages/loom`, `packages/market` | News, story tracking, prices |
| `packages/db` | Postgres schema and migrations |

## Setup

You need Node.js 20.12 or newer, pnpm 9 and Docker.

```bash
git clone https://github.com/JRE-Lab/erebus.git
cd erebus
pnpm install
cp .env.example .env        # set EREBUS_PASS, or EREBUS_ALLOW_NO_AUTH=1 on your own computer
docker compose up -d
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Open http://localhost:3000. To pull news once, run `pnpm ingest`. To run the background loop, run `pnpm worker`.

The site opens without any model key, but it needs an Anthropic or OpenAI key to write or judge forecasts. Those calls cost money, so set `DAILY_BUDGET_USD` first.

## Status

- Tested for this release: install, database setup, sample questions, news pull, type checks, site build and the tests below. The package audit reports no known vulnerabilities (December 2026).
- Not tested for this release: calls to paid models, Docker images, Telegram alerts, and the video and voice tools in `packages/content`. For setup I used a local Postgres 16 with pgvector in place of the Docker one.
- My server's private settings and database are not included.

## Tests

```bash
pnpm typecheck
pnpm test
```

The tests cover the checkable-forecast rules, the freeze at the deadline, calibration, news reading and the password gate. GitHub Actions also sets up a clean database and builds the site.

## How it was built

I designed, directed and tested this project, and built it with AI coding tools.

## License

[MIT](LICENSE)
