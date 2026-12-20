import { timingSafeEqual } from "node:crypto";
import { attachDatabasePool } from "@neon/functions";
import { Pool } from "pg";
import { z } from "zod";

const API_URL = "https://api.scrokroad.com/v1/chat/completions";
const MODEL = "minimax-m3.1-flash";
const MAX_OUTPUT_TOKENS = 400;
// Scrokroad ends a non-streaming request at 115 seconds, so wait a little longer to get its answer.
const REQUEST_TIMEOUT_MS = 120_000;

// Runs allowed per UTC day, across all callers.
const DAILY_RUN_LIMIT = 100;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 90;
const MAX_BODY_BYTES = 1_024;

const SAMPLE_TICKET =
	"I was charged twice for my November invoice. I only have one workspace. Please refund one of the payments and tell me why it happened.";

// Callers pick a task by name and can't send a prompt, so they can't raise the input cost of a run.
const TASKS = {
	"classify-ticket": {
		instructions: "Classify the support ticket. Reply with one word: billing, bug, or question.",
		input: SAMPLE_TICKET,
	},
	"summarize-ticket": {
		instructions: "Summarize the support ticket in one sentence for a support agent.",
		input: SAMPLE_TICKET,
	},
};

const TASK_NAMES = Object.keys(TASKS) as (keyof typeof TASKS)[];
const RunBody = z.object({ task: z.enum(TASK_NAMES) });
const Days = z.coerce.number().int().min(1).max(MAX_DAYS);

// Each field falls back to null on its own, so an odd token count never hides the charge.
const tokenCount = z.number().int().min(0).max(2_147_483_647).nullable().catch(null);
const Completion = z.object({
	choices: z
		.array(
			z.object({
				finish_reason: z.string().nullable().catch(null),
				message: z.object({ content: z.string().nullable().catch(null) }),
			}),
		)
		.catch([]),
	usage: z
		.object({ prompt_tokens: tokenCount, completion_tokens: tokenCount })
		.catch({ prompt_tokens: null, completion_tokens: null }),
	scrokroad: z.object({ charged_usd: z.unknown() }).optional().catch(undefined),
});

const pool = new Pool({
	connectionString: process.env.DATABASE_URL?.replace("sslmode=require", "sslmode=verify-full"),
	max: 5,
});
attachDatabasePool(pool);

let schema: Promise<void> | undefined;

function ensureSchema(): Promise<void> {
	schema ??= createSchema().catch((error) => {
		schema = undefined;
		throw error;
	});
	return schema;
}

// A multi-statement query runs as one transaction, so the lock covers both tables.
async function createSchema(): Promise<void> {
	await pool.query(`
		SELECT pg_advisory_xact_lock(hashtext('scrokroad-task-cost:schema'));
		CREATE TABLE IF NOT EXISTS ai_task_runs (
			id bigserial PRIMARY KEY,
			task text NOT NULL,
			model text NOT NULL,
			request_id text,
			http_status integer,
			input_tokens integer,
			output_tokens integer,
			charged_micros bigint,
			created_at timestamptz NOT NULL DEFAULT now()
		);
		CREATE TABLE IF NOT EXISTS ai_task_daily_runs (
			day date PRIMARY KEY,
			runs integer NOT NULL
		)`);
}

// Saves the run before the model is called, so a run that never finishes still shows up as cost unknown.
async function startRun(task: string): Promise<string | null> {
	const { rows } = await pool.query<{ id: string }>(
		`WITH slot AS (
		   INSERT INTO ai_task_daily_runs (day, runs)
		   VALUES ((now() AT TIME ZONE 'utc')::date, 1)
		   ON CONFLICT (day) DO UPDATE SET runs = ai_task_daily_runs.runs + 1
		   WHERE ai_task_daily_runs.runs < $1
		   RETURNING 1
		 )
		 INSERT INTO ai_task_runs (task, model)
		 SELECT $2, $3 FROM slot
		 RETURNING id`,
		[DAILY_RUN_LIMIT, task, MODEL],
	);
	return rows[0]?.id ?? null;
}

// The charge is a decimal string such as "0.000012". Returns whole micro-dollars (1 USD = 1,000,000),
// or null when the charge is missing or not exact.
function parseUsd(value: unknown): bigint | null {
	if (typeof value !== "string") return null;
	const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(value);
	return match ? BigInt(match[1]! + (match[2] ?? "").padEnd(6, "0")) : null;
}

function formatUsd(micros: string | bigint): string {
	const digits = String(micros).padStart(7, "0");
	return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

async function run(task: keyof typeof TASKS, apiKey: string): Promise<Response> {
	const id = await startRun(task);
	if (!id) return jsonError(`The limit of ${DAILY_RUN_LIMIT} runs per UTC day is reached`, 429);

	let upstream: Response;
	try {
		upstream = await fetch(API_URL, {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: MODEL,
				max_tokens: MAX_OUTPUT_TOKENS,
				messages: [
					{ role: "system", content: TASKS[task].instructions },
					{ role: "user", content: TASKS[task].input },
				],
			}),
			redirect: "error",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch {
		// The model may have run and been charged, so don't send the request again.
		return Response.json(
			{ error: "No response from Scrokroad; the cost of this run is unknown", run_id: id },
			{ status: 502 },
		);
	}

	const requestId = upstream.headers.get("x-request-id");
	const parsed = Completion.safeParse(await upstream.json().catch(() => null));
	const completion = parsed.data;
	const charged = parseUsd(completion?.scrokroad?.charged_usd);
	const usage = completion?.usage;

	let recorded = true;
	try {
		await pool.query(
			`UPDATE ai_task_runs
			 SET request_id = $2, http_status = $3, input_tokens = $4, output_tokens = $5, charged_micros = $6
			 WHERE id = $1`,
			[
				id,
				requestId,
				upstream.status,
				usage?.prompt_tokens ?? null,
				usage?.completion_tokens ?? null,
				charged?.toString() ?? null,
			],
		);
	} catch (error) {
		// The answer is already paid for, so return it. The run stays in the table as cost unknown.
		recorded = false;
		console.error(`[scrokroad-task-cost] could not record run ${id}, request ${requestId}:`, error);
	}

	const result = {
		run_id: id,
		task,
		model: MODEL,
		request_id: requestId,
		charged_usd: charged === null ? null : formatUsd(charged),
		recorded,
	};
	if (!upstream.ok || !completion) {
		const error = upstream.ok
			? "Scrokroad returned an unexpected response"
			: describeStatus(upstream.status);
		return Response.json({ error, ...result }, { status: 502 });
	}
	return Response.json({
		...result,
		input_tokens: completion.usage.prompt_tokens,
		output_tokens: completion.usage.completion_tokens,
		finish_reason: completion.choices[0]?.finish_reason ?? null,
		answer: completion.choices[0]?.message.content ?? null,
	});
}

function describeStatus(status: number): string {
	if (status === 401) return "Scrokroad rejected SCROKROAD_API_KEY";
	if (status === 402) {
		return "Scrokroad returned 402: the balance or the key's spend limit can't cover this run";
	}
	return `Scrokroad returned ${status}`;
}

async function costs(days: number): Promise<Response> {
	const { rows } = await pool.query<{
		task: string;
		model: string;
		runs: number;
		cost_unknown_runs: number;
		input_tokens: string;
		output_tokens: string;
		total_micros: string;
		average_micros: string | null;
	}>(
		`SELECT task, model,
		        count(*)::int AS runs,
		        (count(*) FILTER (WHERE charged_micros IS NULL))::int AS cost_unknown_runs,
		        coalesce(sum(input_tokens), 0)::text AS input_tokens,
		        coalesce(sum(output_tokens), 0)::text AS output_tokens,
		        coalesce(sum(charged_micros), 0)::text AS total_micros,
		        round(avg(charged_micros))::text AS average_micros
		 FROM ai_task_runs
		 WHERE created_at > now() - make_interval(days => $1)
		 GROUP BY task, model
		 ORDER BY sum(charged_micros) DESC NULLS LAST, task, model
		 LIMIT 100`,
		[days],
	);
	return Response.json({
		days,
		tasks: rows.map((row) => ({
			task: row.task,
			model: row.model,
			runs: row.runs,
			cost_unknown_runs: row.cost_unknown_runs,
			input_tokens: Number(row.input_tokens),
			output_tokens: Number(row.output_tokens),
			total_usd: formatUsd(row.total_micros),
			average_usd: row.average_micros === null ? null : formatUsd(row.average_micros),
		})),
	});
}

async function readJson(request: Request): Promise<unknown> {
	if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
	const text = await request.text();
	if (text.length > MAX_BODY_BYTES) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function isAuthorized(request: Request, expected: string): boolean {
	const provided = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
	const expectedBytes = Buffer.from(expected);
	const providedBytes = Buffer.from(provided);
	return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function jsonError(message: string, status: number, headers?: Record<string, string>): Response {
	return Response.json({ error: message }, { status, headers });
}

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/") {
			return Response.json({
				name: "Track what each AI task costs with Scrokroad",
				routes: ["POST /run { task }", "GET /costs?days=30"],
				tasks: TASK_NAMES,
			});
		}
		if (url.pathname !== "/run" && url.pathname !== "/costs") return jsonError("Not found", 404);

		const apiKey = process.env.SCROKROAD_API_KEY?.trim();
		const token = process.env.SCROKROAD_FUNCTION_TOKEN ?? "";
		if (!apiKey) return jsonError("Set SCROKROAD_API_KEY", 503);
		if (token.length < 32) {
			return jsonError("Set SCROKROAD_FUNCTION_TOKEN to at least 32 characters", 503);
		}
		if (!isAuthorized(request, token)) {
			return jsonError("Unauthorized", 401, { "www-authenticate": "Bearer" });
		}

		try {
			if (url.pathname === "/run") {
				if (request.method !== "POST") return jsonError("Use POST", 405, { allow: "POST" });
				const body = RunBody.safeParse(await readJson(request));
				if (!body.success) {
					return jsonError(`Send a JSON body with task set to one of: ${TASK_NAMES.join(", ")}`, 400);
				}
				await ensureSchema();
				return await run(body.data.task, apiKey);
			}

			if (request.method !== "GET") return jsonError("Use GET", 405, { allow: "GET" });
			const days = Days.safeParse(url.searchParams.get("days") ?? DEFAULT_DAYS);
			if (!days.success) return jsonError(`days must be a whole number from 1 to ${MAX_DAYS}`, 400);
			await ensureSchema();
			return await costs(days.data);
		} catch (error) {
			console.error("[scrokroad-task-cost] failed:", error);
			return jsonError("Cost store unavailable", 503);
		}
	},
};
