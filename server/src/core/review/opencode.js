/**
 * Copyright AlpineReplay Inc, 2026. All rights reserved.
 * Author: Leo Khramov
 */

// opencode CLI adapter for the reviewer. Same runAndParse contract as
// gemini.js and claude.js.
//
// CLI surface verified against opencode v2.4.4 (2026-12-04):
//   opencode run [flags] [<message...>]
//     --standalone        A private server for this run. Without it the
//                         run joins the shared background service, which
//                         never sees this run's OPENCODE_CONFIG_CONTENT
//                         (so the read-only agent below wouldn't exist).
//     --archived          Keeps the session out of session lists.
//     --agent <name>      The read-only agent defined in OPENCODE_CONFIG.
//     --format json       One JSON event per line: step_start, tool_use,
//                         text, step_finish, error.
//     -m provider/model#variant
//                         The model and its reasoning variant. The
//                         `opencode/` provider bills the OpenCode (Zen)
//                         account the CLI is signed in to.
//   stdin is joined with the message argument, so the bulk of the prompt
//   goes over stdin and the output contract goes on argv, as for gemini.
//
// Like gemini there is no CLI-side schema, so the reply goes through the
// same salvage, coercion and ajv validation.

import {
    REVIEWER_DIRECTIVE,
    coerceReviewShape,
    mapReviewerRun,
    salvageJsonObject,
    spawnReviewer,
} from "./gemini.js"
import { normalizeFindings } from "./codex.js"

// The reasoning variants each model offers as a review effort, strongest
// first, as `opencode run -m <model>#<variant>` accepted them on
// 2026-12-04.
export const OPENCODE_EFFORTS = Object.freeze({
    "opencode/gemini-4-neon": Object.freeze(["xhigh", "high", "medium"]),
    "opencode/muse-ember-1.0": Object.freeze(["high"]),
})

// Own keys only: a model named "constructor" has none.
export const opencodeEffortsOf = (model) =>
    Object.hasOwn(OPENCODE_EFFORTS, model) ? OPENCODE_EFFORTS[model] : null

export const OPENCODE_AGENT = "review-orchestrator"

// The agent the reviewer runs as: an allowlist, because a denylist misses
// tools it doesn't name (v2.4.4 still offered `execute`, `skill` and the
// user's global MCP servers with bash denied). The wildcard comes first;
// opencode drops denied tools from the model's tool list, leaving read
// (which also lists directories), grep and glob. The project config is
// disabled in opencodeEnv, so a reviewed repo's opencode.json can't
// loosen this.
const OPENCODE_CONFIG = Object.freeze({
    snapshot: false,
    agent: {
        [OPENCODE_AGENT]: {
            mode: "primary",
            description: "Read-only code reviewer (review-orchestrator)",
            permission: {
                "*": "deny",
                read: "allow",
                grep: "allow",
                glob: "allow",
            },
        },
    },
})

// The server's environment plus the reviewer's config. REVIEW_ORCH_SKIP
// turns off the review-orchestrator opencode plugin inside the reviewer.
export const opencodeEnv = (env = process.env) => ({
    ...env,
    REVIEW_ORCH_SKIP: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_CONFIG),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
})

export const buildOpencodeArgs = ({ config }) => {
    const o = config.reviewer?.opencode ?? {}
    const model = o.model ?? "opencode/gemini-4-neon"
    const args = [
        "run",
        "--standalone",
        "--archived",
        "--agent",
        OPENCODE_AGENT,
        "--format",
        "json",
        "-m",
        o.effort ? `${model}#${o.effort}` : model,
    ]
    for (const extra of o.extraArgs ?? []) args.push(extra)
    args.push(REVIEWER_DIRECTIVE)
    return args
}

const timeoutSecondsOf = (config) =>
    config.reviewer?.opencode?.timeoutSeconds ??
    config.limits?.codexTimeoutSeconds ??
    600

// Tool events carry the full output of every read and grep, so a review
// of a few large files would pass the stdout cap. Only the reply and
// errors matter; step and tool events are dropped as they stream.
// opencode writes "type" first in each event.
const DROPPED_EVENT =
    /^\s*\{\s*"type"\s*:\s*"(tool_use|step_start|step_finish)"/

export const keepOpencodeLine = (head) => !DROPPED_EVENT.test(head)

export const runOpencode = ({ repoRoot, prompt, config, spawn, now }) =>
    spawnReviewer({
        keepLine: keepOpencodeLine,
        binary: config.reviewer?.opencode?.binary ?? "opencode",
        args: buildOpencodeArgs({ config }),
        env: opencodeEnv(),
        repoRoot,
        prompt,
        spawn,
        now,
        timeoutMs: timeoutSecondsOf(config) * 1000,
        maxStdoutBytes: config.limits?.maxCodexOutputBytes ?? 1024 * 1024,
    })

const FENCED = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/

const fail = (code, message) => ({ ok: false, error: { code, message } })

// The run's kept events, one JSON object per stdout line. The reply is
// the last `text` part (earlier ones precede tool calls); an `error`
// event fails the run.
export const parseOpencodeOutput = (rawStdout, validator) => {
    if (typeof rawStdout !== "string" || rawStdout.trim() === "") {
        return fail("EMPTY_OUTPUT", "opencode produced no stdout")
    }
    const events = []
    for (const line of rawStdout.split("\n")) {
        if (line.trim() === "") continue
        try {
            events.push(JSON.parse(line))
        } catch {
            // Not an event line; ignored.
        }
    }
    if (events.length === 0) {
        return fail("INVALID_JSON", "opencode stdout had no JSON events")
    }
    const error = events.find((e) => e?.type === "error")
    if (error) {
        const message = error.error?.message
        return fail(
            "OPENCODE_ERROR",
            typeof message === "string"
                ? message
                : `opencode returned ${error.error?.type ?? "an unknown error"}`
        )
    }
    const texts = events.filter(
        (e) => e?.type === "text" && typeof e.part?.text === "string"
    )
    const inner = texts.at(-1)?.part.text.trim() ?? ""
    if (inner === "") {
        return fail("EMPTY_RESULT", "opencode run ended without a reply")
    }

    let parsed
    let salvaged = false
    try {
        parsed = JSON.parse(FENCED.exec(inner)?.[1] ?? inner)
    } catch {
        parsed = salvageJsonObject(inner)
        salvaged = parsed !== undefined
        if (parsed === undefined) {
            return fail(
                "INVALID_JSON",
                "opencode reply is not JSON and contained no balanced JSON object"
            )
        }
    }

    parsed = normalizeFindings(coerceReviewShape(parsed))
    if (!validator(parsed)) {
        return {
            ok: false,
            error: {
                code: "SCHEMA_INVALID",
                message: "opencode reply failed schema validation",
                details: validator.errors,
            },
        }
    }
    return { ok: true, value: parsed, salvaged }
}

export const runAndParse = async ({
    repoRoot,
    prompt,
    config,
    schema,
    spawn,
    validator,
    now = Date.now,
}) => {
    const v = validator ?? schema.validator()
    const raw = await runOpencode({ repoRoot, prompt, config, spawn, now })

    return mapReviewerRun({
        name: "opencode",
        raw,
        timeoutSeconds: timeoutSecondsOf(config),
        maxStdoutBytes: config.limits?.maxCodexOutputBytes ?? 1024 * 1024,
        parse: () => parseOpencodeOutput(raw.rawStdout, v),
    })
}
